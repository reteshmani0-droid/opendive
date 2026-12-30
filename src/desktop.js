import OpenAI from "openai";
import { CuaClient } from "./cua.js";
import { extractJson, makeModelClient, sleep } from "./agent.js";

const SYSTEM = `You are OpenDive, a Skydive-style desktop agent. You see a screenshot of the whole desktop, a list of open windows, and (after an "inspect") the target app's accessibility tree with element tokens. Complete the goal by acting on this real computer.

Reply with ONLY one JSON object (no markdown) with one of these shapes:
{"action":"launch","name":"app display name, e.g. Notepad"}
{"action":"inspect","app":"window/app name substring, optional"}
{"action":"click_token","token":"s0000000a:11"}
{"action":"type_token","token":"s0000000a:11","text":"text to set/type"}
{"action":"click","x":123,"y":456}
{"action":"type","text":"text to type at the current focus"}
{"action":"hotkey","keys":["ctrl","s"]}
{"action":"press","key":"return"}
{"action":"scroll","direction":"down","x":123,"y":456,"amount":3}
{"action":"wait","seconds":1}
{"action":"done","result":"your final answer"}

Grounding rules (this is how accuracy happens):
- For native apps, prefer inspect -> click_token/type_token: tokens come from the live accessibility tree the driver just returned, so they cannot miss by a few pixels. In the tree, row [N] of snapshot s0000000a is token "s0000000a:N". Only use rows whose actions include what you need (invoke for buttons, set_value/text for fields).
- Use pixel "click" (x,y in screenshot pixels of the image you were shown, top-left origin; driver maps the scaled frame back) only for surfaces missing from the tree: games, canvas, some Electron/Chromium content. Add "count":2 for double-click, "button":"right" for right-click.
- After launching an app, inspect it before acting. After any click, the next screenshot/tree tells you what changed — re-inspect when tokens may have changed (snapshot ids rotate).
- Click a field before pixel-typing into it; type_token sets a field directly when the tree offers it.
- Prefer hotkeys (ctrl+s, ctrl+a) over hunting through menus, unless the goal names a menu item — then inspect and use its token.

Rules:
- Actions run in the background against the target window when possible; do not assume the user is watching.
- Never type passwords or secrets you were not given in the goal. Never confirm payments/purchases unless the goal explicitly says to.
- When the goal is verifiably complete on screen, answer "done" with what you did/observed. Your "done" is double-checked against a fresh screenshot, so finish the job, don't claim it.
- Do not ask the user questions.`;

const TOKEN_RE = /^s[0-9a-f]{8}:\d+$/;

// cua-driver's own contract: background delivery is mandatory first; only a
// background_unavailable result licenses a foreground retry. Doing that
// escalation here (deterministically) beats hoping the model notices.
async function tool(driver, name, args) {
  try {
    return await driver.callTool(name, args);
  } catch (err) {
    if (!args.delivery_mode && /background_unavailable|background delivery|foreground/i.test(err.message)) {
      console.error(`[opendive:desktop] ${name} unavailable in background, retrying foreground`);
      return driver.callTool(name, { ...args, delivery_mode: "foreground" });
    }
    throw err;
  }
}

// Skydive-shaped loop: screenshot (vision) -> model JSON action -> cua-driver
// tool -> repeat, with accessibility-tree grounding (inspect/tokens) as the
// precise path and pixels as the fallback, plus a verifier pass on "done".
export async function runDesktopAgent(goal, { client, cua, onStep } = {}) {
  const { client: model, model: modelName } = makeModelClient(client);
  const driver = cua || new CuaClient();
  const ownDriver = !cua;
  const maxSteps = Number(process.env.OPENDIVE_MAX_STEPS || 30);
  const state = { target: null }; // {pid, window_id} of the app being driven
  let verifyAttempts = 0;

  const emit = (entry) => { try { onStep?.(entry); } catch { /* progress is best-effort */ } };

  try {
    await driver.callTool("start_session", { session: "opendive" }).catch(() => {});
    const messages = [
      { role: "system", content: SYSTEM },
      { role: "user", content: `Goal: ${goal}` },
    ];

    for (let step = 0; step < maxSteps; step++) {
      const shot = await driver.callTool("get_desktop_state", { session: "opendive", max_image_dimension: 1280 });
      if (!shot.image) throw new Error("cua-driver returned no screenshot");
      const wins = await driver.callTool("list_windows", { session: "opendive", on_screen_only: true }).catch(() => ({ text: "" }));

      messages.push({
        role: "user",
        content: [
          { type: "text", text: `Screenshot ${shot.structured?.screenshot_width || "?"}x${shot.structured?.screenshot_height || "?"} (real ${shot.structured?.screen_width || "?"}x${shot.structured?.screen_height || "?"}).\nOpen windows:\n${wins.text.slice(0, 1500)}\n\nNext JSON action:` },
          { type: "image_url", image_url: { url: `data:${shot.image.mimeType};base64,${shot.image.data}` } },
        ],
      });
      // Keep only the latest screenshot in context; older frames waste tokens and mislead.
      for (let i = 1; i < messages.length - 1; i++) {
        if (Array.isArray(messages[i].content)) messages[i].content = [{ type: "text", text: "(earlier screenshot omitted)" }];
      }

      const res = await model.chat.completions.create({ model: modelName, messages, temperature: 0.2 });
      const text = res.choices?.[0]?.message?.content?.trim() || "";
      messages.push({ role: "assistant", content: text });

      let cmd;
      try { cmd = extractJson(text); }
      catch (err) {
        messages.push({ role: "user", content: `Error: ${err.message}. Reply with one JSON action.` });
        continue;
      }

      if (cmd.action === "done") {
        const claimed = cmd.result || "Done.";
        if (process.env.OPENDIVE_VERIFY_DONE !== "0" && verifyAttempts < 2) {
          verifyAttempts++;
          const verdict = await verifyDone(model, modelName, goal, claimed, shot).catch(() => null);
          emit({ step: step + 1, action: "verify_done", observation: verdict ? `complete=${verdict.complete}` : "verifier unavailable, accepting", at: new Date().toISOString() });
          if (verdict && !verdict.complete) {
            messages.push({ role: "user", content: `A verifier checked your screenshot and says the goal is NOT complete yet. Missing: ${verdict.missing || "(unspecified)"}. Keep going.` });
            console.error(`[opendive:desktop] done rejected by verifier: ${verdict.missing || ""}`);
            continue;
          }
        }
        return claimed;
      }

      const observation = await actDesktop(driver, cmd, shot, state)
        .catch((e) => `Action error: ${e.message}`);
      console.error(`[opendive:desktop] step ${step + 1}: ${cmd.action} -> ${String(observation).slice(0, 200)}`);
      emit({ step: step + 1, action: cmd.action, observation: String(observation).slice(0, 300), at: new Date().toISOString() });
      messages.push({ role: "user", content: `Observation: ${observation}` });
    }
    return `Stopped after ${maxSteps} steps without finishing.`;
  } finally {
    if (ownDriver) {
      await driver.callTool("end_session", { session: "opendive" }).catch(() => {});
      await driver.close();
    }
  }
}

// One extra vision call: is the claimed result actually true on this screen?
// Fail-open (null) on any error — a broken verifier must not brick finished work.
async function verifyDone(model, modelName, goal, claimed, shot) {
  const res = await model.chat.completions.create({
    model: modelName,
    temperature: 0,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: `You are verifying whether a desktop agent finished its goal. Reply with ONLY JSON: {"complete":true|false,"missing":"what is still not done, only if incomplete"}.\n\nGoal: ${goal}\nAgent claims: ${claimed}\n\nThis screenshot was taken after the agent claimed completion. Judge only what is visible.` },
        { type: "image_url", image_url: { url: `data:${shot.image.mimeType};base64,${shot.image.data}` } },
      ],
    }],
  });
  const text = res.choices?.[0]?.message?.content?.trim() || "";
  const verdict = extractJson(text);
  return { complete: Boolean(verdict.complete), missing: String(verdict.missing || "") };
}

async function resolveWindow(driver, cmd, state) {
  const s = { session: "opendive" };
  if (cmd.pid && cmd.window_id) return { pid: Number(cmd.pid), window_id: Number(cmd.window_id) };
  if (state.target) return state.target;
  const wins = await driver.callTool("list_windows", cmd.app ? { ...s, app: String(cmd.app) } : { ...s, on_screen_only: true });
  const all = wins.structured?._legacy_windows || [];
  const pick = all.find((w) => w.title !== "Program Manager") || all[0];
  if (!pick) throw new Error("inspect: no windows found. Launch an app first, or pass app/pid.");
  return { pid: pick.pid, window_id: pick.window_id };
}

async function actDesktop(driver, cmd, shot, state) {
  const s = { session: "opendive" };
  const capture = shot?.structured?.capture_id ? { capture_id: shot.structured.capture_id } : {};
  switch (cmd.action) {
    case "launch": {
      if (!cmd.name) throw new Error("launch needs name");
      const r = await driver.callTool("launch_app", { ...s, name: String(cmd.name) });
      const win = r.structured?.windows?.[0];
      if (r.structured?.pid && win?.window_id) state.target = { pid: r.structured.pid, window_id: win.window_id };
      await sleep(1000);
      return `Launched ${cmd.name} (pid ${r.structured?.pid ?? "?"}${state.target ? `, window_id ${state.target.window_id}` : ""}). ${r.text.slice(0, 300)} Next: {"action":"inspect"} to get clickable element tokens for this app.`;
    }
    case "inspect": {
      const target = await resolveWindow(driver, cmd, state);
      const r = await tool(driver, "get_window_state", { ...s, pid: target.pid, window_id: target.window_id, include_screenshot: false });
      if (r.structured?.pid && r.structured?.window_id) state.target = { pid: r.structured.pid, window_id: r.structured.window_id };
      return `Accessibility tree for ${r.structured?.app_name || "window"} "${r.structured?.window_title || ""}" (token for row [N] is ${r.structured?.snapshot_id || "sXXXXXXXX"}:N):\n${r.text.slice(0, 6000)}`;
    }
    case "click_token": {
      if (!TOKEN_RE.test(String(cmd.token || ""))) throw new Error(`click_token needs a valid token like "s0000000a:11", got: ${cmd.token}`);
      const r = await tool(driver, "click", { ...s, element_token: String(cmd.token), ...(cmd.button ? { button: cmd.button } : {}) });
      await sleep(400);
      return `Clicked token ${cmd.token}. ${r.text.slice(0, 300)}`;
    }
    case "type_token": {
      if (!TOKEN_RE.test(String(cmd.token || ""))) throw new Error(`type_token needs a valid token like "s0000000a:11", got: ${cmd.token}`);
      const r = await tool(driver, "type_text", { ...s, element_token: String(cmd.token), text: String(cmd.text ?? "") });
      return `Set text on token ${cmd.token}. ${r.text.slice(0, 300)}`;
    }
    case "click": {
      const x = Number(cmd.x), y = Number(cmd.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("click needs numeric x,y (screenshot pixels)");
      const r = await tool(driver, "click", {
        ...s, ...capture, scope: "desktop", x, y,
        ...(cmd.button ? { button: cmd.button } : {}),
        ...(cmd.count ? { count: Math.min(3, Math.max(1, cmd.count | 0)) } : {}),
      });
      await sleep(400);
      return `Clicked (${x},${y}). ${r.text.slice(0, 300)}`;
    }
    case "type": {
      const r = await tool(driver, "type_text", { ...s, scope: "desktop", text: String(cmd.text ?? "") });
      return `Typed. ${r.text.slice(0, 300)}`;
    }
    case "hotkey": {
      if (!Array.isArray(cmd.keys) || cmd.keys.length < 2) throw new Error("hotkey needs keys array, e.g. [\"ctrl\",\"s\"]");
      const r = await tool(driver, "hotkey", { ...s, scope: "desktop", keys: cmd.keys.map(String) });
      await sleep(300);
      return `Hotkey ${cmd.keys.join("+")}. ${r.text.slice(0, 300)}`;
    }
    case "press": {
      if (!cmd.key) throw new Error("press needs key");
      const r = await tool(driver, "press_key", { ...s, scope: "desktop", key: String(cmd.key) });
      await sleep(300);
      return `Pressed ${cmd.key}. ${r.text.slice(0, 300)}`;
    }
    case "scroll": {
      const args = { ...s, scope: "desktop", direction: ["up", "down", "left", "right"].includes(cmd.direction) ? cmd.direction : "down", amount: Math.min(50, Math.max(1, cmd.amount | 0 || 3)) };
      if (Number.isFinite(Number(cmd.x)) && Number.isFinite(Number(cmd.y))) Object.assign(args, capture, { x: Number(cmd.x), y: Number(cmd.y) });
      const r = await tool(driver, "scroll", args);
      return `Scrolled ${args.direction}. ${r.text.slice(0, 300)}`;
    }
    case "wait":
      await sleep(Math.min(10, Math.max(0, Number(cmd.seconds) || 1)) * 1000);
      return "Waited.";
    default:
      throw new Error(`Unknown action: ${cmd.action}`);
  }
}
