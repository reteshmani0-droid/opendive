#!/usr/bin/env node
import { runAgent } from './agent.js';
import { startServer } from './openmausbot.js';

const args = process.argv.slice(2);
const serve = args.includes('--serve');
const goal = args.filter(a => a !== '--serve').join(' ').trim();

if (serve) {
  const port = Number(process.env.OPENDIVE_PORT || 8787);
  startServer(port);
} else if (goal) {
  runAgent(goal)
    .then(result => {
      console.log('\n=== OpenDive result ===\n');
      console.log(result);
      process.exit(0);
    })
    .catch(err => {
      console.error('OpenDive error:', err.message);
      process.exit(1);
    });
} else {
  console.log(`OpenDive - operator-style agent

Usage:
  node src/index.js "your goal here"
  node src/index.js --serve              # receive tasks from OpenMausBot

Env:
  OPENAI_API_KEY     (required)
  OPENAI_BASE_URL    (optional, OpenAI-compatible endpoint)
  OPENDIVE_MODEL     (optional, default: gpt-4.1-mini)
  OPENDIVE_PORT      (optional, default: 8787)
  OPENDIVE_HEADLESS  (optional, default: false)`);
}
