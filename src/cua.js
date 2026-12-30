import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

// Desktop control goes through cua-driver — the same driver OpenMausBot
// bundles (docs/computer-use-integration.md: "CUA is the only local
// desktop-control provider"). OpenDive spawns `cua-driver mcp` (stdio
// JSON-RPC) and calls its tools; no second input stack, no robotjs.
export function findCuaDriver() {
  const candidates = [];
  if (process.env.CUA_DRIVER_PATH) candidates.push(process.env.CUA_DRIVER_PATH);
  const exe = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (dir) candidates.push(join(dir, exe), join(dir, "cua-driver"));
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, "Programs", "openmausbot", "resources", "cua-driver.exe"));
  }
  if (process.platform === "darwin") {
    candidates.push("/Applications/OpenMausBot.app/Contents/Resources/cua-driver");
  }
  return candidates.find((c) => existsSync(c)) || null;
}

export class CuaClient {
  constructor(binary = findCuaDriver()) {
    if (!binary) {
      throw new Error(
        "cua-driver not found. Install OpenMausBot (it bundles cua-driver), " +
        "put cua-driver on PATH, or set CUA_DRIVER_PATH to the binary."
      );
    }
    this.binary = binary;
    this.proc = null;
    this.buf = "";
    this.nextId = 0;
    this.pending = new Map();
    this.stderrTail = "";
  }

  async start() {
    if (this.proc) return;
    this.proc = spawn(this.binary, ["mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr.on("data", (d) => { this.stderrTail = (this.stderrTail + d).slice(-2000); });
    this.proc.stdout.on("data", (d) => this.#onData(d));
    this.proc.on("exit", (code) => {
      for (const [, reject] of this.pending.values()) reject(new Error(`cua-driver exited (${code})`));
      this.pending.clear();
      this.proc = null;
    });
    const init = await this.#rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "opendive", version: "0.2.0" },
    }, 30000);
    this.serverInstructions = init?.result?.instructions || "";
    this.#notify("notifications/initialized");
  }

  #onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    }
  }

  #rpc(method, params, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cua-driver ${method} timed out (${this.stderrTail.slice(-300)})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  #notify(method) {
    this.proc?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params: {} }) + "\n");
  }

  async callTool(name, args = {}) {
    if (!this.proc) await this.start();
    const msg = await this.#rpc("tools/call", { name, arguments: args });
    const result = msg.result;
    if (!result) throw new Error(`cua-driver ${name} failed: ${JSON.stringify(msg.error || msg).slice(0, 500)}`);
    const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    const image = (result.content || []).find((c) => c.type === "image")
      ? { data: result.content.find((c) => c.type === "image").data, mimeType: result.content.find((c) => c.type === "image").mimeType || "image/png" }
      : null;
    if (result.isError) throw new Error(`cua-driver ${name}: ${text.slice(0, 500)}`);
    return { text, image, structured: result.structuredContent || null };
  }

  async close() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    try { proc.stdin.end(); } catch { /* already gone */ }
    setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, 500).unref?.();
  }
}
