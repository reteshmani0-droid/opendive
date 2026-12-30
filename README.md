# OpenDive

OpenDive is a Skydive-style agent: give it a goal in words, it looks at a screen, decides the next action, acts, and repeats until the goal is done. It has two surfaces:

- **Browser** — a real Chromium via Playwright (`open`, `click`, `type`, `read`, …).
- **Desktop** — this computer's actual apps via [`cua-driver`](https://github.com/trycua/cua) (the same driver OpenMausBot bundles): screenshot → vision model → coordinate click / type / hotkey / launch, looped.

It plugs into OpenMausBot two ways (below): as an **MCP plugin server** a bot can call, and as an **HTTP jobs API** an automation/webhook can call.

## Setup

```bash
npm install
npx playwright install chromium   # browser mode only
```

```bash
# required — any OpenAI-compatible endpoint. For --desktop the model must accept images.
export OPENAI_API_KEY=your_key
# optional
export OPENAI_BASE_URL=https://api.openai.com/v1
export OPENDIVE_MODEL=gpt-4.1-mini
export OPENDIVE_PORT=8787
export OPENDIVE_HEADLESS=false
export OPENDIVE_MAX_STEPS=25
```

On Windows PowerShell use `$env:OPENAI_API_KEY="..."`.

Check everything is wired (model env, cua-driver discovery, live screen probe):

```bash
node src/index.js --check
```

`--check` finds cua-driver in this order: `$CUA_DRIVER_PATH` → `PATH` → OpenMausBot's bundled copy (`%LOCALAPPDATA%\Programs\openmausbot\resources\cua-driver.exe` on Windows, `/Applications/OpenMausBot.app/Contents/Resources/cua-driver` on macOS).

## Run a task from the command line

```bash
node src/index.js "Find the top story on https://news.ycombinator.com and summarize it"
node src/index.js --desktop "Open Notepad, type a haiku about the sea, save it as Desktop\haiku.txt"
```

Desktop actions are logged to stderr (`[opendive:desktop] step N: …`) — that's your audit trail. Browser `read` observations include the live page's interactive elements with ready-made CSS selectors, which the model reuses instead of guessing.

## OpenMausBot integration

### Option A — MCP plugin (recommended)

OpenMausBot injects MCP servers into a bot's `--mcp-config` (Plugins panel). Add OpenDive as one:

```jsonc
{
  "mcpServers": {
    "opendive": {
      "command": "node",
      "args": ["C:/path/to/opendive/src/index.js", "--mcp"],
      "env": {
        "OPENAI_API_KEY": "...",
        "OPENDIVE_ALLOW_DESKTOP": "1"   // only if you want bots to drive this desktop
      }
    }
  }
}
```

The bot then has two tools:

- `opendive_task { goal, mode: "browser" | "desktop" }` — run a whole task, returns the final result.
- `opendive_health {}` — model + cua-driver status.

### Option B — HTTP jobs API (webhooks/automations)

```bash
node src/index.js --serve
curl -X POST http://127.0.0.1:8787/task \
  -H "Content-Type: application/json" \
  -d '{"goal":"Go to https://example.com and tell me the page title","mode":"browser","callbackUrl":"http://127.0.0.1:9999/result"}'
```

`POST /task` returns `202 { ok, jobId, status: "running" }` immediately — a task can take minutes, so it doesn't hold the HTTP request open. Poll `GET /jobs/<jobId>` until `status` is `done`/`error`, or pass a `callbackUrl` (POSTed `{ ok, jobId, goal, mode, result, error }` on completion, awaited before the job is marked finished). Add `"sync": true` for the old blocking behaviour (`200 { ok, result }`).

`GET /health` returns `{ ok, agent: "opendive", model, desktop: { available, binary, allowed }, runningJobs }`.

### OpenMausBot connection

Point an OpenMausBot automation/webhook at `POST http://<host>:8787/task` with a JSON body:

```json
{
  "goal": "the task for OpenDive to do",
  "mode": "browser",
  "callbackUrl": "https://...optional callback..."
}
```

## Safety

- `--serve` binds `127.0.0.1` by default (`OPENDIVE_HOST` to change). Set `OPENDIVE_TOKEN` to require `Authorization: Bearer <token>` (or `x-opendive-token`) on task/job routes.
- Desktop driving from the HTTP/MCP surfaces requires `OPENDIVE_ALLOW_DESKTOP=1` on the OpenDive process; without it those callers get a clear `403`/tool error. Typing `--desktop "..."` on the CLI is you instructing your own machine, so it works without the env var.
- The desktop system prompt forbids typing secrets it wasn't given and confirming payments unless the goal says so — but a prompt is not a sandbox. Don't point unattended desktop tasks at banking/password flows.

## Honest limits

- **No realtime voice.** Skydive is voice-first with a live audio loop; OpenDive takes text goals (CLI, webhook, or an OpenMausBot bot relaying speech-to-text). Adding a mic loop needs an STT/TTS stack this repo deliberately doesn't bundle yet.
- **Standalone cua-driver, not OpenMausBot's embedded pipe.** OpenMausBot's own computer use runs an app-owned embedded daemon (its permission prompt is OpenMausBot's). OpenDive spawns `cua-driver mcp` itself, which attaches to/starts a standalone daemon — same driver, same tools, different permission identity. On a machine where OpenMausBot is the app granting access, prefer giving the bot the MCP/`opendive_task` surface (Option A) with `OPENDIVE_ALLOW_DESKTOP=1` set by you, so the grant is explicit.
- The model must be vision-capable for `--desktop` (screenshots are sent every step; older screenshots are dropped from context to bound cost).

## Tests

```bash
npm test   # node --test: JSON-action parsing, HTTP jobs API, MCP stdio handshake
```
