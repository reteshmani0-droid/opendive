import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { extractJson } from "../src/agent.js";
import { createTaskServer } from "../src/openmausbot.js";

test("extractJson handles fences and surrounding text", () => {
  assert.deepEqual(extractJson('```json\n{"action":"done","result":"x"}\n```'), { action: "done", result: "x" });
  assert.deepEqual(extractJson('here: {"action":"wait","seconds":1} ok'), { action: "wait", seconds: 1 });
  assert.throws(() => extractJson("no json here"), /did not return JSON/);
  assert.throws(() => extractJson("{bad"), /did not return JSON|JSON/);
});

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}

test("http server: health, validation, async job + callback, sync compat", async () => {
  delete process.env.OPENDIVE_TOKEN;
  delete process.env.OPENDIVE_ALLOW_DESKTOP;
  let callbackBody = null;
  const callbackServer = (await import("node:http")).createServer((req, res) => {
    let d = "";
    req.on("data", (c) => d += c);
    req.on("end", () => { callbackBody = JSON.parse(d); res.writeHead(200); res.end("{}"); });
  });
  const cbUrl = await listen(callbackServer);
  const server = createTaskServer({ run: async (goal, { mode }) => `did:${mode}:${goal}` });
  const base = await listen(server);
  try {
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.agent, "opendive");
    assert.equal(healthBody.desktop.allowed, false);

    const bad = await fetch(`${base}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(bad.status, 400);

    const desktopBlocked = await fetch(`${base}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "x", mode: "desktop" }) });
    assert.equal(desktopBlocked.status, 403);

    const post = await fetch(`${base}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "hi", callbackUrl: `${cbUrl}/result` }) });
    assert.equal(post.status, 202);
    const { jobId } = await post.json();
    assert.ok(jobId);

    let job = null;
    for (let i = 0; i < 50; i++) {
      job = await (await fetch(`${base}/jobs/${jobId}`)).json();
      if (job.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(job.status, "done");
    assert.equal(job.result, "did:browser:hi");
    assert.equal(callbackBody.result, "did:browser:hi");
    assert.equal(callbackBody.jobId, jobId);

    const sync = await fetch(`${base}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "yo", sync: true }) });
    assert.equal(sync.status, 200);
    assert.equal((await sync.json()).result, "did:browser:yo");
  } finally {
    server.close();
    callbackServer.close();
  }
});

test("mcp stdio: initialize, tools/list, opendive_health without a model key", async () => {
  const proc = spawn(process.execPath, ["src/index.js", "--mcp"], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
    env: { ...process.env, OPENAI_API_KEY: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");
  const waitFor = async (id) => {
    for (let i = 0; i < 100; i++) {
      const hit = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m?.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no reply for id ${id}; got: ${lines.join(" | ")}`);
  };
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    const init = await waitFor(1);
    assert.equal(init.result.serverInfo.name, "opendive");
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = await waitFor(2);
    assert.deepEqual(tools.result.tools.map((t) => t.name), ["opendive_task", "opendive_health"]);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "opendive_health", arguments: {} } });
    const call = await waitFor(3);
    const parsed = JSON.parse(call.result.content[0].text);
    assert.equal(parsed.agent, "opendive");
    assert.ok("desktop" in parsed);
  } finally {
    proc.kill();
  }
});
