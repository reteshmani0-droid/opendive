import OpenAI from "openai";
import { BrowserSession } from "./browser.js";
import { runDesktopAgent } from "./desktop.js";

const SYSTEM = `You are OpenDive, an operator-style web agent (Skydive-style goals, browser surface).
You complete the user's goal by using browser actions.

Reply with ONLY one JSON object (no markdown) with one of these shapes:
{"action":"open","url":"https://..."}
{"action":"click","selector":"css selector"}
{"action":"type","selector":"css selector","text":"text to type","submit":true|false}
{"action":"select","selector":"css selector","value":"option value or label"}
{"action":"press","key":"Enter"}
{"action":"scroll","direction":"down"|"up"}
{"action":"read"}
{"action":"wait","seconds":1}
{"action":"back"}
{"action":"done","result":"your final answer for the user"}

Rules:
- Start by opening the most relevant URL.
- Use "read" when you need to see the page. It returns an ARIA snapshot (role/name tree) plus interactive elements with ready-made selectors.
- Prefer each element's "roleSelector" (e.g. role:button[name="Save"]) — it resolves by accessible name via getByRole and survives re-renders that break CSS paths. Fall back to the listed CSS "selector", or text:<string>, when no roleSelector fits.
- Re-"read" after navigation or a big DOM change; stale selectors time out loudly instead of clicking the wrong thing.
- When the goal is complete, respond with action "done" and a clear result.
- Do not ask the user questions. Make the best reasonable choice.`;

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function extractJson(text) {
  const cleaned = String(text).replace(/```(?:json)?/gi, "");
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("Model did not return JSON: " + String(text).slice(0, 200));
  return JSON.parse(m[0]);
}

export function makeModelClient(injected) {
  if (injected) return { client: injected, model: process.env.OPENDIVE_MODEL || "gpt-4.1-mini" };
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required (or set OPENAI_BASE_URL to a local OpenAI-compatible endpoint that needs no key: set OPENAI_API_KEY=local)");
  return {
    client: new OpenAI({ apiKey, baseURL: process.env.OPENAI_BASE_URL || undefined }),
    model: process.env.OPENDIVE_MODEL || "gpt-4.1-mini",
  };
}

export async function runAgent(goal, { client, browser, onStep } = {}) {
  const { client: model, model: modelName } = makeModelClient(client);
  const session = browser || new BrowserSession();
  const ownBrowser = !browser;
  if (ownBrowser) await session.launch();
  const maxSteps = Number(process.env.OPENDIVE_MAX_STEPS || 25);

  const messages = [
    { role: "system", content: SYSTEM },
    { role: "user", content: `Goal: ${goal}` },
  ];

  try {
    for (let step = 0; step < maxSteps; step++) {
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

      let observation;
      try { observation = await session.act(cmd); }
      catch (err) { observation = `Action error: ${err.message}`; }
      console.error(`[opendive] step ${step + 1}: ${cmd.action} -> ${String(observation).slice(0, 200)}`);
      try { onStep?.({ step: step + 1, action: cmd.action, observation: String(observation).slice(0, 300), at: new Date().toISOString() }); } catch { /* progress is best-effort */ }

      messages.push({ role: "user", content: `Observation:\n${String(observation).slice(0, 6000)}\n\nNext JSON action:` });
    }
    return `Stopped after ${maxSteps} steps without finishing. Last page: ${await session.pageInfo()}`;
  } finally {
    if (ownBrowser) await session.close();
  }
}

export async function runTask(goal, { mode = "browser", onStep } = {}) {
  if (mode === "desktop") return runDesktopAgent(goal, { onStep });
  if (mode === "browser") return runAgent(goal, { onStep });
  throw new Error(`unknown mode: ${mode} (expected "browser" or "desktop")`);
}

// Voice in/out over the same OpenAI-compatible client (Whisper STT + TTS).
// Mic capture itself is not bundled — record to a file (any recorder app)
// and pass it in; see --voice in src/index.js.
export async function transcribeAudio(filePath, { client } = {}) {
  const { client: model } = makeModelClient(client);
  const { createReadStream } = await import("node:fs");
  const res = await model.audio.transcriptions.create({
    model: process.env.OPENDIVE_STT_MODEL || "whisper-1",
    file: createReadStream(filePath),
  });
  return String(res.text || "").trim();
}

export async function speakText(text, { client } = {}) {
  const { client: model } = makeModelClient(client);
  const res = await model.audio.speech.create({
    model: process.env.OPENDIVE_TTS_MODEL || "tts-1",
    voice: process.env.OPENDIVE_TTS_VOICE || "alloy",
    input: String(text).slice(0, 4000),
    response_format: "mp3",
  });
  return Buffer.from(await res.arrayBuffer());
}

export function desktopAllowed() {
  return process.env.OPENDIVE_ALLOW_DESKTOP === "1";
}
