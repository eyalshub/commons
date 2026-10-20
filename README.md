# Commons

Commons is a local gateway that sits between a coding agent (Claude Code, or any OpenAI-chat client) and the model providers, using your own API keys. It forwards every request unchanged and records each call as a trajectory in SQLite and JSONL, with turns, tool joins, token usage and cost, so you can see what your agent did and what it cost. Memory and routing are built on top of those records in later milestones.

```bash
npm install
npm test
npm run check
```

Not supported yet: subscription login (Claude Max / ChatGPT), the OpenAI Responses API, and memory (arrives in M2).
