import readline from "node:readline";
import { desktopAllowed, runTask } from "./agent.js";
import { health } from "./openmausbot.js";

// Minimal MCP (stdio, line-delimited JSON-RPC) server so OpenMausBot can add
// OpenDive as a plugin MCP server in a bot's --mcp-config (see
// OpenMausBot docs/computer-use-integration.md: "Plugins = MCP servers
// over stdio"). The bot then calls opendive_task itself; no hand-rolled
// socket proxy, no second contract.
const TOOLS = [
  {
    name: "opendive_task",
    description: "Run an OpenDive agent task. mode=browser drives a real Chromium with Playwright; mode=desktop drives this computer's desktop apps via cua-driver (Skydive-style: screenshot -> coordinates -> click/type/hotkey). Desktop requires OPENDIVE_ALLOW_DESKTOP=1 in this server's env.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "What to do, e.g. 'Open Notepad, type a haiku about the sea, save it to Desktop\\haiku.txt' (desktop) or 'Go to https://news.ycombinator.com and summarize the top story' (browser)." },
        mode: { type: "string", enum: ["browser", "desktop"], default: "browser" },
      },
      required: ["goal"],
    },
  },
  {
    name: "opendive_health",
    description: "OpenDive status: model, whether cua-driver (desktop control) was found, and whether desktop mode is allowed.",
    inputSchema: { type: "object", properties: {} },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}
function toolResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function emitProgress(progressToken, entry) {
  if (!progressToken) return;
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken, progress: entry.step || 0, total: Number(process.env.OPENDIVE_MAX_STEPS || 0) || undefined, message: entry.action || "" },
  }) + "\n");
}

// Caller (the bot) can pass params._meta.progressToken on tools/call and
// gets a notifications/progress per agent step instead of silence.
export async function handleMessage(msg, { onStep } = {}) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case "initialize":
        return { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "opendive", version: "0.3.0" } };
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        if (name === "opendive_health") return toolResult(JSON.stringify(health(), null, 1));
        if (name === "opendive_task") {
          const goal = String(args.goal || "").trim();
          if (!goal) return toolResult("opendive_task needs a non-empty goal", true);
          const mode = args.mode === "desktop" ? "desktop" : "browser";
          if (mode === "desktop" && !desktopAllowed()) {
            return toolResult("Desktop mode is disabled. Set OPENDIVE_ALLOW_DESKTOP=1 in the OpenDive MCP server env (see README) to let OpenDive drive this desktop.", true);
          }
          const progressToken = params?._meta?.progressToken;
          const result = await runTask(goal, {
            mode,
            onStep: (entry) => { emitProgress(progressToken, entry); onStep?.(entry); },
          });
          return toolResult(result);
        }
        return toolResult(`unknown tool: ${name}`, true);
      }
      default:
        if (!isNotification) replyError(id, -32601, `method not found: ${method}`);
        return undefined;
    }
  } catch (err) {
    if (isNotification) return undefined;
    if (method === "tools/call") return toolResult(err.message, true);
    replyError(id, -32603, err.message);
    return undefined;
  }
}

export function startMcpServer() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); }
    catch { return; }
    const result = await handleMessage(msg);
    if (result !== undefined && msg.id !== undefined && msg.id !== null) reply(msg.id, result);
  });
  console.error("[opendive:mcp] stdio server ready (tools: opendive_task, opendive_health)");
}
