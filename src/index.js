#!/usr/bin/env node
import { desktopAllowed, runAgent } from "./agent.js";
import { runDesktopAgent } from "./desktop.js";
import { startServer, health } from "./openmausbot.js";
import { startMcpServer } from "./mcp.js";
import { CuaClient, findCuaDriver } from "./cua.js";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const goal = args.filter((a) => !a.startsWith("--")).join(" ").trim();

async function doctor() {
  const cua = findCuaDriver();
  const report = { ...health(), apiKeySet: Boolean(process.env.OPENAI_API_KEY), baseURL: process.env.OPENAI_BASE_URL || null };
  if (cua) {
    const client = new CuaClient(cua);
    try {
      const size = await client.callTool("get_screen_size", {});
      const wins = await client.callTool("list_windows", { on_screen_only: true });
      report.desktopCheck = { screen: size.text.trim(), windows: wins.text.split("\n").filter((l) => l.startsWith("- ")).length };
    } catch (err) {
      report.desktopCheck = { error: err.message };
    } finally {
      await client.close();
    }
  }
  console.log(JSON.stringify(report, null, 1));
}

if (has("--check")) {
  doctor().catch((e) => { console.error("OpenDive check error:", e.message); process.exit(1); });
} else if (has("--serve")) {
  startServer(Number(process.env.OPENDIVE_PORT || 8787));
} else if (has("--mcp")) {
  startMcpServer();
} else if (goal) {
  const desktop = has("--desktop");
  if (desktop && !desktopAllowed() && process.env.OPENDIVE_ALLOW_DESKTOP !== "1") {
    // A goal typed on this CLI is the person's own instruction to this
    // computer, so it is consent enough; the env gate exists for the
    // unattended server/MCP surfaces. Still say so once.
    console.error("[opendive] --desktop from the CLI: driving this desktop now. (Server/MCP callers need OPENDIVE_ALLOW_DESKTOP=1.)");
  }
  (desktop ? runDesktopAgent(goal) : runAgent(goal))
    .then((result) => {
      console.log("\n=== OpenDive result ===\n");
      console.log(result);
      process.exit(0);
    })
    .catch((err) => {
      console.error("OpenDive error:", err.message);
      process.exit(1);
    });
} else {
  console.log(`OpenDive - Skydive-style agent: browser (Playwright) + desktop (cua-driver vision loop), built to plug into OpenMausBot.

Usage:
  node src/index.js "your goal here"            # browser task
  node src/index.js --desktop "open Notepad and type hello"
  node src/index.js --serve                     # HTTP jobs API for OpenMausBot/webhooks
  node src/index.js --mcp                       # MCP stdio server for OpenMausBot bots
  node src/index.js --check                     # doctor: model env, cua-driver, screen

Env:
  OPENAI_API_KEY          (required; any OpenAI-compatible endpoint)
  OPENAI_BASE_URL         (optional)
  OPENDIVE_MODEL          (optional, default: gpt-4.1-mini — needs vision for --desktop)
  OPENDIVE_PORT           (optional, default: 8787)
  OPENDIVE_HOST           (optional, default: 127.0.0.1)
  OPENDIVE_TOKEN          (optional Bearer/x-opendive-token for --serve)
  OPENDIVE_HEADLESS       (optional, default: false)
  OPENDIVE_MAX_STEPS      (optional, default: 25 browser / 30 desktop)
  OPENDIVE_ALLOW_DESKTOP  (=1 lets --serve/--mcp callers drive this desktop)
  CUA_DRIVER_PATH         (optional; default: PATH, then OpenMausBot's bundled cua-driver)`);
}
