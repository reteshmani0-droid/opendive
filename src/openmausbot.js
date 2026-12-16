import http from "node:http";
import { runAgent } from "./agent.js";

export function startServer(port = 8787) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${port}`);

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true, agent: "opendive" });
    }

    if (req.method === "POST" && url.pathname === "/task") {
      try {
        const body = await readBody(req);
        const goal = String(body.goal || "").trim();
        if (!goal) return json(res, 400, { ok: false, error: "goal is required" });

        console.log(`[opendive] task: ${goal}`);
        const result = await runAgent(goal);

        if (body.callbackUrl) {
          fetch(body.callbackUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ok: true, goal, result, agent: "opendive" }),
          }).catch((err) => console.error("[opendive] callback failed:", err.message));
        }

        return json(res, 200, { ok: true, result });
      } catch (err) {
        console.error("[opendive] error:", err.message);
        return json(res, 500, { ok: false, error: err.message });
      }
    }

    json(res, 404, { ok: false, error: "not found" });
  });

  server.listen(port, () => {
    console.log(`[opendive] listening on http://localhost:${port}`);
    console.log(`[opendive] health: GET  /health`);
    console.log(`[opendive] task:   POST /task {"goal":"..."}`);
  });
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
