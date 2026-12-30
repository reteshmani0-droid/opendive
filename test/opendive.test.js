import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { extractJson } from "../src/agent.js";
import { runDesktopAgent } from "../src/desktop.js";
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
  const server = createTaskServer({ run: async (goal, { mode, onStep }) => { onStep?.({ step: 1, action: "read", observation: "ok", at: new Date().toISOString() }); return `did:${mode}:${goal}`; } });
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
    assert.equal(job.steps.length, 1);
    assert.equal(job.steps[0].action, "read");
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

test("desktop loop: inspect -> click_token, background->foreground retry, done verified", async () => {
  const cuaCalls = [];
  let clickAttempts = 0;
  const fakeCua = {
    async callTool(name, args = {}) {
      cuaCalls.push({ name, args });
      switch (name) {
        case "start_session": case "end_session": return { text: "ok", structured: {} };
        case "get_desktop_state": return {
          text: "", image: { data: "AA==", mimeType: "image/png" },
          structured: { capture_id: "cap1", screenshot_width: 800, screenshot_height: 600, screen_width: 800, screen_height: 600 },
        };
        case "list_windows": return {
          text: '- Fake.exe (pid 42) "Fake" [window_id: 7]',
          structured: { _legacy_windows: [{ pid: 42, window_id: 7, title: "Fake" }] },
        };
        case "get_window_state": return {
          text: 'window_id=7 pid=42 snapshot_id=s0000000a\n- [1] Button "OK" [actions=[invoke]]',
          structured: { pid: 42, window_id: 7, snapshot_id: "s0000000a", app_name: "Fake.exe", window_title: "Fake" },
        };
        case "click":
          clickAttempts++;
          if (clickAttempts === 1) throw new Error("background_unavailable: Chromium window ignores posted events");
          return { text: "clicked", structured: {} };
        default: return { text: "ok", structured: {} };
      }
    },
    async close() {},
  };

  const replies = [
    { action: "inspect", app: "Fake" },
    { action: "click_token", token: "s0000000a:1" },
    { action: "done", result: "clicked OK" },
  ];
  let mainCalls = 0;
  const fakeModel = {
    chat: { completions: { create: async ({ messages }) => {
      if (JSON.stringify(messages).includes("verifying whether")) {
        return { choices: [{ message: { content: JSON.stringify({ complete: true }) } }] };
      }
      const reply = replies[mainCalls++];
      assert.ok(reply, "model called more times than scripted");
      return { choices: [{ message: { content: JSON.stringify(reply) } }] };
    } } },
  };

  const steps = [];
  const result = await runDesktopAgent("click OK in Fake", { client: fakeModel, cua: fakeCua, onStep: (s) => steps.push(s) });
  assert.equal(result, "clicked OK");

  const stateCall = cuaCalls.find((c) => c.name === "get_window_state");
  assert.equal(stateCall.args.pid, 42);
  assert.equal(stateCall.args.window_id, 7);

  const clicks = cuaCalls.filter((c) => c.name === "click");
  assert.equal(clicks.length, 2, "background failure must retry exactly once, in foreground");
  assert.equal(clicks[0].args.element_token, "s0000000a:1");
  assert.equal(clicks[1].args.delivery_mode, "foreground");

  assert.ok(steps.some((s) => s.action === "inspect"));
  assert.ok(steps.some((s) => s.action === "verify_done"));
});
