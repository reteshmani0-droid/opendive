import OpenAI from "openai";
import { CuaClient } from "./cua.js";
import { extractJson, makeModelClient, sleep } from "./agent.js";

const SYSTEM = `You are OpenDive, a Skydive-style desktop agent. You see a screenshot of the whole desktop and a list of open windows. Complete the goal by acting on this real computer.

Reply with ONLY one JSON object (no markdown) with one of these shapes:
{"action":"launch","name":"app display name, e.g. Notepad"}
{"action":"click","x":123,"y":456}   // x,y in screenshot pixels of the image you were shown, top-left origin. Add "count":2 for double-click, "button":"right" for right-click.
{"action":"type","text":"text to type at the current focus"}
{"action":"hotkey","keys":["ctrl","s"]}
{"action":"press","key":"return"}
{"action":"scroll","direction":"down","x":123,"y":456,"amount":3}
{"action":"wait","seconds":1}
{"action":"done","result":"your final answer"}

Rules:
- Coordinates are pixels in the screenshot image you received (it may be scaled down from the real screen; the driver maps them back). Be precise about where things are in the image.
- Click a field before typing into it. Prefer hotkeys (ctrl+s, ctrl+a) over hunting through menus.
- After launching an app, wait a second, then look again before acting.
- Actions run in the background against the target window when possible; do not assume the user is watching.
- Never type passwords or secrets you were not given in the goal. Never confirm payments/purchases unless the goal explicitly says to.
- When the goal is verifiably complete on screen, answer "done" with what you did/observed. Do not ask the user questions.`;

// Skydive-shaped loop: screenshot (vision) -> model JSON action -> cua-driver
// tool -> repeat. Coordinates come from the get_desktop_state capture; passing
// its capture_id lets the driver map the downscaled frame back to real pixels.
export async function runDesktopAgent(goal, { client, cua } = {}) {
  const { client: model, model: modelName } = makeModelClient(client);
  const driver = cua || new CuaClient();
  const ownDriver = !cua;
  const maxSteps = Number(process.env.OPENDIVE_MAX_STEPS || 30);
  const history = [];
  let lastShot = null;
  let lastWindows = "";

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
      lastShot = shot;
      lastWindows = wins.text;
      history.push(lastWindows.split("\n").filter((l) => l.startsWith("- ")).join("; "));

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
      if (cmd.action === "done") return cmd.result || "Done.";

      const observation = await actDesktop(driver, cmd, lastShot).catch((e) => `Action error: ${e.message}`);
      console.error(`[opendive:desktop] step ${step + 1}: ${cmd.action} -> ${String(observation).slice(0, 200)}`);
      messages.push({ role: "user", content: `Observation: ${observation}` });
    }
    return `Stopped after ${maxSteps} steps without finishing. Open windows: ${lastWindows.slice(0, 500)}`;
  } finally {
    if (ownDriver) {
      await driver.callTool("end_session", { session: "opendive" }).catch(() => {});
      await driver.close();
    }
  }
}

async function actDesktop(driver, cmd, shot) {
  const s = { session: "opendive" };
  const capture = shot?.structured?.capture_id ? { capture_id: shot.structured.capture_id } : {};
  switch (cmd.action) {
    case "launch": {
      if (!cmd.name) throw new Error("launch needs name");
      const r = await driver.callTool("launch_app", { ...s, name: String(cmd.name) });
      await sleep(1000);
      return `Launched ${cmd.name}. ${r.text.slice(0, 300)}`;
    }
    case "click": {
      const x = Number(cmd.x), y = Number(cmd.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("click needs numeric x,y (screenshot pixels)");
      const r = await driver.callTool("click", {
        ...s, ...capture, scope: "desktop", x, y,
        ...(cmd.button ? { button: cmd.button } : {}),
        ...(cmd.count ? { count: Math.min(3, Math.max(1, cmd.count | 0)) } : {}),
      });
      await sleep(400);
      return `Clicked (${x},${y}). ${r.text.slice(0, 300)}`;
    }
    case "type": {
      const r = await driver.callTool("type_text", { ...s, scope: "desktop", text: String(cmd.text ?? "") });
      return `Typed. ${r.text.slice(0, 300)}`;
    }
    case "hotkey": {
      if (!Array.isArray(cmd.keys) || cmd.keys.length < 2) throw new Error("hotkey needs keys array, e.g. [\"ctrl\",\"s\"]");
      const r = await driver.callTool("hotkey", { ...s, scope: "desktop", keys: cmd.keys.map(String) });
      await sleep(300);
      return `Hotkey ${cmd.keys.join("+")}. ${r.text.slice(0, 300)}`;
    }
    case "press": {
      if (!cmd.key) throw new Error("press needs key");
      const r = await driver.callTool("press_key", { ...s, scope: "desktop", key: String(cmd.key) });
      await sleep(300);
      return `Pressed ${cmd.key}. ${r.text.slice(0, 300)}`;
    }
    case "scroll": {
      const args = { ...s, scope: "desktop", direction: ["up", "down", "left", "right"].includes(cmd.direction) ? cmd.direction : "down", amount: Math.min(50, Math.max(1, cmd.amount | 0 || 3)) };
      if (Number.isFinite(Number(cmd.x)) && Number.isFinite(Number(cmd.y))) Object.assign(args, capture, { x: Number(cmd.x), y: Number(cmd.y) });
      const r = await driver.callTool("scroll", args);
      return `Scrolled ${args.direction}. ${r.text.slice(0, 300)}`;
    }
    case "wait":
      await sleep(Math.min(10, Math.max(0, Number(cmd.seconds) || 1)) * 1000);
      return "Waited.";
    default:
      throw new Error(`Unknown action: ${cmd.action}`);
  }
}
