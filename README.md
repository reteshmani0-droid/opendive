# OpenDive

OpenDive is a small operator-style agent that can browse the web to complete a goal, and can receive tasks from OpenMausBot through a webhook.

It is inspired by computer-use/operator agents: give it a goal, it opens a browser, looks at the page, decides the next action, and repeats until done.

## What it does

- Runs an agent loop with an OpenAI-compatible model.
- Controls a real browser with Playwright (open, click, type, scroll, read text).
- Exposes a webhook (`/task`) so OpenMausBot (or any HTTP caller) can send it work.
- Reports the result back to a callback URL when one is provided.

## Setup

```bash
npm install
npx playwright install chromium
```

Set environment variables:

```bash
# required
export OPENAI_API_KEY=your_key

# optional
export OPENAI_BASE_URL=https://api.openai.com/v1   # any OpenAI-compatible endpoint
export OPENDIVE_MODEL=gpt-4.1-mini                  # model to use
export OPENDIVE_PORT=8787                           # webhook port
export OPENDIVE_HEADLESS=false                      # show the browser
```

On Windows PowerShell use `$env:OPENAI_API_KEY="..."`.

## Run a task from the command line

```bash
node src/index.js "Find the top story on https://news.ycombinator.com and summarize it"
```

## Run as an OpenMausBot-connected agent (webhook)

```bash
node src/index.js --serve
```

Then send a task:

```bash
curl -X POST http://localhost:8787/task \
  -H "Content-Type: application/json" \
  -d '{"goal":"Go to https://example.com and tell me the page title","callbackUrl":"http://localhost:9999/result"}'
```

### OpenMausBot connection

Point an OpenMausBot automation/webhook at `POST http://<host>:8787/task` with a JSON body:

```json
{
  "goal": "the task for OpenDive to do",
  "callbackUrl": "https://...optional callback..."
}
```

Response:

```json
{ "ok": true, "result": "..." }
```

`GET /health` returns `{ "ok": true, "agent": "opendive" }`.

## Notes

- OpenDive acts on pages. Do not point it at accounts or actions you do not authorize.
- For signed-in work, run with `OPENDIVE_HEADLESS=false` and sign in manually in the opened browser.
- This is a small scaffold, not a hardened production agent.
