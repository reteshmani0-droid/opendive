import OpenAI from "openai";
import { BrowserSession } from "./browser.js";

const SYSTEM = `You are OpenDive, an operator-style web agent.
You complete the user's goal by using browser actions.

Reply with ONLY one JSON object (no markdown) with one of these shapes:
{"action":"open","url":"https://..."}
{"action":"click","selector":"css selector"}
{"action":"type","selector":"css selector","text":"text to type","submit":true|false}
{"action":"scroll","direction":"down"|"up"}
{"action":"read"}
{"action":"done","result":"your final answer for the user"}

Rules:
- Start by opening the most relevant URL.
- Use "read" when you need to see the page.
- Prefer simple, robust CSS selectors (role/text is not supported; use CSS).
- When the goal is complete, respond with action "done" and a clear result.
- Do not ask the user questions. Make the best reasonable choice.`;

function extractJson(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("Model did not return JSON: " + text.slice(0, 200));
  return JSON.parse(m[0]);
}

export async function runAgent(goal) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required");

  const client = new OpenAI({
    apiKey,
    baseURL: process.env.OPENAI_BASE_URL || undefined,
  });
  const model = process.env.OPENDIVE_MODEL || "gpt-4.1-mini";
  const browser = new BrowserSession();
  await browser.launch();

  const messages = [
    { role: "system", content: SYSTEM },
    { role: "user", content: `Goal: ${goal}` },
  ];

  try {
    for (let step = 0; step < 20; step++) {
      const res = await client.chat.completions.create({
        model,
        messages,
        temperature: 0.2,
      });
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
      try {
        observation = await browser.act(cmd);
      } catch (err) {
        observation = `Action error: ${err.message}`;
      }

      // keep context small
      const obs = String(observation).slice(0, 6000);
      messages.push({ role: "user", content: `Observation:\n${obs}\n\nNext JSON action:` });
    }
    return "Stopped after 20 steps without finishing. Last page: " + (await browser.pageInfo());
  } finally {
    await browser.close();
  }
}
