import http from "node:http";
import { randomUUID } from "node:crypto";
import { desktopAllowed, runTask } from "./agent.js";
import { findCuaDriver } from "./cua.js";

const jobs = new Map();

export function health() {
  const cua = findCuaDriver();
  return {
    ok: true,
    agent: "opendive",
    version: "0.3.0",
    model: process.env.OPENDIVE_MODEL || "gpt-4.1-mini",
    desktop: { available: Boolean(cua), binary: cua, allowed: desktopAllowed() },
    runningJobs: [...jobs.values()].filter((j) => j.status === "running").length,
  };
}

async function postCallback(url, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    return res.ok;
  } finally {
    clearTimeout(timer);
  }
}

export function createTaskServer({ run = runTask } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const token = process.env.OPENDIVE_TOKEN;
    const authed = !token || req.headers.authorization === `Bearer ${token}` || req.headers["x-opendive-token"] === token;

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, health());
    }

    if (req.method === "GET" && url.pathname.startsWith("/jobs/")) {
      if (!authed) return json(res, 401, { ok: false, error: "unauthorized" });
      const job = jobs.get(url.pathname.slice("/jobs/".length));
      if (!job) return json(res, 404, { ok: false, error: "job not found" });
      return json(res, 200, { ok: true, ...job });
    }

    if (req.method === "POST" && url.pathname === "/task") {
      if (!authed) return json(res, 401, { ok: false, error: "unauthorized (set Authorization: Bearer $OPENDIVE_TOKEN)" });
      let body;
      try { body = await readBody(req); }
      catch (err) { return json(res, 400, { ok: false, error: err.message }); }
      const goal = String(body.goal || "").trim();
      if (!goal) return json(res, 400, { ok: false, error: "goal is required" });
      const mode = body.mode === "desktop" ? "desktop" : "browser";
      if (mode === "desktop" && !desktopAllowed()) {
        return json(res, 403, { ok: false, error: "desktop mode disabled: set OPENDIVE_ALLOW_DESKTOP=1 on the OpenDive server to let tasks drive this desktop" });
      }

      const job = {
        jobId: randomUUID(),
        goal, mode,
        status: "running",
        steps: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs.set(job.jobId, job);

      const task = (async () => {
        try {
          job.result = await run(goal, {
            mode,
            onStep: (entry) => {
              job.steps.push(entry);
              if (job.steps.length > 100) job.steps.splice(0, job.steps.length - 100);
              job.updatedAt = new Date().toISOString();
            },
          });
          job.status = "done";
        } catch (err) {
          job.error = err.message;
          job.status = "error";
        }
        job.updatedAt = new Date().toISOString();
        if (body.callbackUrl) {
          job.callbackOk = await postCallback(body.callbackUrl, {
            ok: job.status === "done", jobId: job.jobId, goal, mode,
            result: job.result, error: job.error, agent: "opendive",
          }).catch((e) => { console.error("[opendive] callback failed:", e.message); return false; });
          job.updatedAt = new Date().toISOString();
        }
        return job;
      })();

      if (body.sync) {
        await task;
        return json(res, job.status === "done" ? 200 : 500, {
          ok: job.status === "done", jobId: job.jobId, result: job.result, error: job.error,
        });
      }
      return json(res, 202, { ok: true, jobId: job.jobId, status: "running", poll: `/jobs/${job.jobId}` });
    }

    json(res, 404, { ok: false, error: "not found" });
  });
  return server;
}

export function startServer(port = 8787, opts = {}) {
  const host = process.env.OPENDIVE_HOST || "127.0.0.1";
  const server = createTaskServer(opts);
  server.listen(port, host, () => {
    console.log(`[opendive] listening on http://${host}:${port}`);
    console.log(`[opendive] health: GET  /health`);
    console.log(`[opendive] task:   POST /task {"goal":"...","mode":"browser"}` );
    console.log(`[opendive] jobs:   GET  /jobs/<jobId>  (POST returns 202 unless {"sync":true})`);
  });
  return server;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1_000_000) reject(new Error("body too large")); });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}
