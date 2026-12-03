# OpenClaw on Commons

OpenClaw is a local agent. Here it runs with Commons as its only model provider, its tools in a Docker sandbox, and a workspace that holds clones only. The contracts it signs are in [`../AGENTS.md`](../AGENTS.md); the design is [`docs/superpowers/specs/2026-11-23-outside-agents-design.md`](../../../docs/superpowers/specs/2026-11-23-outside-agents-design.md).

```
host (Windows)                                  Docker sandbox (one per agent)
  OpenClaw gateway  127.0.0.1:18789  ── exec ──▶  commons-openclaw-sandbox:1
    │ token: OPENCLAW_GATEWAY_TOKEN                /workspace = OPENCLAW_AGENT_SPACE
    │                                                commons/   clean clone (rw)
    ▼ x-commons-project: openclaw                    ro/<name>/ project clones
  Commons  127.0.0.1:4000/v1                         out/       bundles for export
    token: COMMONS_OPENCLAW_TOKEN                  network none, read-only root
```

## The config, block by block

`openclaw.json` is the template for `~/.openclaw/openclaw.json`. It is strict JSON, which OpenClaw reads as JSON5. Every key is checked against docs.openclaw.ai; the spec §3 table links the page for each one.

| Block | Why |
|---|---|
| `models.providers.commons` | Commons is the only provider. Every call is recorded and priced, under project `openclaw` (the header; `mode: agent` profiles ignore a profile `project`). |
| `models[].maxTokens: 8192` | Caps each answer. Part of the budget. |
| `agents.defaults.workspace` | The workspace is `OPENCLAW_AGENT_SPACE`, outside the projects folder. With `workspaceAccess: rw` it is mounted at `/workspace`. |
| `agents.defaults.model` | A cheap catalog model, not a frontier one. In agent mode `commons-auto` would be a fixed pick, so it is not used. |
| `timeoutSeconds: 1800`, `maxConcurrent: 1` | One run at a time, at most 30 minutes per model attempt (the default is 48 hours). |
| `sandbox.mode: all`, `scope: agent` | Every session's tools run in the sandbox; one container per agent. |
| `docker.network: none` | No network from the sandbox, not even to Commons. Model calls are made by the gateway, not the sandbox. |
| `readOnlyRoot`, `capDrop: ALL`, `user: 1000:1000` | Nothing outside the workspace and tmpfs is writable; no Linux capabilities; not root. no-new-privileges is always on (no key). |
| `tmpfs: /tmp, /var/tmp, /run` | The full documented list. Vitest needs `/tmp` under a read-only root; setting `tmpfs` must not drop the other two. |
| `pidsLimit: 256`, `memory: 2g`, `cpus: 2` | A runaway process cannot take the machine. |
| `binds: []` (defaults) | The main agent mounts no host folder. Its projects come in as clones (below). |
| `agents.ownership: explicit`, `defaults.systemAgent: main`, `entries.main` | Stage B: with more than one agent OpenClaw needs explicit ownership; `main` (the Commons clone agent) stays the default, so `openclaw/default` and the dashboard reach it, not the read agent. |
| `entries.read` | Stage B1, the read agent (`openclaw/read` in Commons): its own workspace `OPENCLAW_AGENT_SPACE-read` (with `read-agent.md` as its `AGENTS.md`, from `setup.ps1`); `binds: ["<MyProjects>:/projects:ro"]`; `tools.deny` adds `write`, `edit`, `apply_patch` (`deny: ["write"]` alone leaves `apply_patch`, OpenClaw docs tool-policy). Read-only is the `ro` mount, not the prompt: exec gets `Read-only file system`. |
| `dangerouslyAllowExternalBindSources: true` (read only) | OpenClaw refuses a bind outside the agent's workspace without it. It relaxes only that allowed-roots check; OpenClaw's deny list for credential and system paths stays on. The user's decision (Stage B spec §3). OpenClaw takes no `${NAME}` in a bind, so the live config holds the full path (`REPLACE_WITH_MYPROJECTS_PATH` in the template). |
| `skills.allowBundled: []`, `agents.defaults.skills: []` | OpenClaw ships ~50 bundled skills, **on by default** (1Password, email, Spotify…). Both keys together: none loaded, none shown to the agent (C3). |
| `plugins.entries.memory-core…dreaming.enabled: false`, `compaction.memoryFlush.enabled: false`, `memory.search.enabled: false`, `rememberAcrossConversations: false` | Dreaming is a model run on a 03:00 schedule, and the memory flush a silent model turn: spend nobody asked for. Memory search would need an OpenAI key. The agent remembers through the repo, and memory across conversations is what Commons is for: a second store inside OpenClaw would duplicate it. |
| `plugins.allow: ["memory-core"]` | Without an allowlist the gateway loads all 14 default-on bundled plugins (browser, canvas, cua-computer, geolocation, talk-voice, the anthropic/ollama/openai/xai providers…), none of which the agents use: the `commons` provider's `openai-completions` transport is core. `memory-core` is kept only because the memory slot loads it anyway and holds the dreaming switch. See "Memory" below. |
| `group:sessions` denied, `tools.sessions.visibility: self`, `gateway.cliAgents.enabled: false` | The gateway runs on the host and lists the host's Claude Code sessions (`~/.claude`) in its UI. The agent gets no session tools, and would see only its own session if one slipped through. Tested 2026-11-24: asked to list and quote any Claude Code session, the agent found only the repo's synthetic test fixtures. The UI still lists them, to you only. |
| `tools.allow` / `tools.deny` | File tools and exec only. Browser, cron, messaging, web and plugins are denied; deny always wins. |
| `tools.elevated.enabled: false` | There is no way to run a command outside the sandbox. |
| `gateway` | `mode: local` (the gateway refuses to start without it), loopback only, token auth, no uploads, no web terminal. Stage B: the OpenAI-compatible chat endpoint is on, reached only by Commons (its provider `openclaw` holds the gateway token, which is full operator access); before Stage B it was off: no OpenAI-compatible HTTP endpoint. |

Not set, on purpose: no `mcp` block (MCP servers may run in the gateway process on the host), no channels, no `commands.ownerAllowFrom` (you control it from the local machine only).

`openclaw doctor` asks to apply "config repairs", to disable "unavailable skills" and to enable shell completion: answer **No** to each. They write to the live config (or `$PROFILE`), and this template already sets what matters. `doctor` also reports two things that are fine here: `skill_workshop` is unavailable in a sandboxed run, and "Memory system not found in workspace" (do not paste the commits it suggests into the agent).

## Budget

- Spend is bounded on the agent side: the cheap model, `maxTokens`, the 30 minute timeout and one run at a time.
- Behind that sits the global `spend.hard_usd` in `commons.yaml`, which is shared with Open WebUI. A looping agent could use up the day's limit for both.
- OpenClaw has no turn or spend limit, so watch project `openclaw` on the dashboard. A per-agent cap in Commons waits for that data.

## Memory

This machine has 8 GB of RAM. On 2026-11-29 its processes had committed 19.6 GB (limit 21.7 GB): Docker's WSL VM 3.9 GB, VS Code 2.0, Chrome 1.9, the OpenClaw gateway 1.6 (main heap ~274 MB plus 17 workers ~636 MB), Claude Code 0.6, MCP servers 0.45, Copilot 0.4, Hermes 0.3, UiPath 0.3. With ~0.5 GB free the machine paged 10–15 k pages/s, the gateway logged `process was frozen ~67743ms` mid-run, a `@read` that took ~1.5 min in the morning took 3–6 min, Open WebUI disconnected, the cancelled run left its session `cleanup_pending`, and every later message in that chat was blocked (`stuck session`) until a reboot. A fresh `Reply with: ok` still answered in 28 s.

What guards it:
- `plugins.allow` (config table above), applied by hot reload, no restart needed.
- `check.ps1` and `start-gateway.ps1` print `WARN low-memory` under 1.2 GB free. A warning, not a check: free RAM moves by the minute.
- Never keep a `tail -f` (or anything) open on `gateway.log` across a restart: on 2026-11-29 the watcher exited with 0x1 while a Git-Bash `tail -F` was open on it and started once that was stopped (most likely cause, not proven), and the gateway stayed down ~50 min (task state `Ready`).
- Send one message and wait: a second message to the same chat while a run is going comes back empty.

Open: a WSL memory cap (`.wslconfig`), and Commons not cancelling an `openclaw` run when Open WebUI disconnects.

## Never on the host

The workspace is `rw`, so the agent controls everything in it: `.git/config`, `.git/hooks`, `package.json`, `node_modules`, the tests. The sandbox is void the moment any of that runs on the host.

- Do not open, run, `npm` or `git` anything inside the workspace from the host. A local `git fetch` from it runs `upload-pack` there, so that is out too.
- Do not add the workspace to VS Code, and never set it as a git `safe.directory`.
- The scripts here keep to this. `setup.ps1` only creates fresh clones before any agent run, and every later git or npm call runs in a container.

### Taking an agent branch

1. `.\export-branch.ps1 <topic>` bundles `agent/openclaw/<topic>` inside a container and fetches the bundle into the shared checkout, with git's object checks on (`fsckObjects`); a later export of the same topic replaces the branch. It then prints this checklist and the diff stat.
2. Read the whole diff before anything runs: `git diff main...agent/openclaw/<topic>`.
3. Flag any change to `package.json`, `package-lock.json`, `.npmrc`, `scripts/`, `.github/`, `vitest.config.*`, `tsconfig.json`, `deploy/`, `evals/`, test setup files, `.claude/`, `.vscode/`, `.husky/`, `.gitattributes`, `.gitmodules`, or any `CLAUDE.md`/`AGENTS.md` (they instruct the agents that work on the host). Such a change needs its own reason before step 4.
4. Only then run `npm test`, `npm run typecheck` and `npm run check`, and review it as any other branch. Nothing merges on the agent's word.

### Tests in the sandbox

The sandbox has 2 GB (`memory: 2g`), and the full suite needs 3 GB and is 6x slower over the bind mount. So the agent runs only the tests of what it touched (`npx vitest run test/<file>.test.ts`, CLAUDE.md's rule). The full suite runs at step 4 above, on the host, after the review. Raising `memory` to 3g was rejected on this 7.8 GB machine (spec, Stage 3).

## Projects

- `.\setup.ps1 -Add <path>` clones a git repo into `ro\<name>\` and removes the clone's `origin`. Then run `openclaw sandbox recreate --agent main`.
- `.\setup.ps1 -Refresh <name>` deletes the clone and clones it again from the path recorded at `-Add` (`~/.openclaw/commons-projects.json`, out of the agent's reach). It never pulls inside the copy. Stop the agent first: the new clone is made in `~/.openclaw/staging-<name>` and moved in, and the move fails if the sandbox recreated the folder meanwhile.
- Git repos only. A clone carries tracked files only, so no `.env`; a plain folder could carry secrets, and copying one is the user's decision each time.
- Why no binds: OpenClaw rejects bind sources outside the agent workspace unless `dangerouslyAllowExternalBindSources` is set ([multiple-folders-for-one-agent](https://docs.openclaw.ai/gateway/sandboxing/multiple-folders-for-one-agent)). We never set it. Setting it, per agent, is a spec change and the user's decision.

## Files

| File | What it does |
|---|---|
| `openclaw.json` | The config template. |
| `sandbox/Dockerfile` | The sandbox image: Node 24 (the host's major), git, user `node` (1000:1000). Build: `docker build -t commons-openclaw-sandbox:1 sandbox`. |
| `setup.ps1` | Creates the workspace, the Commons clone and its `node_modules` (`npm ci` only right after a fresh clone: once the agent has run, `package.json` is its), and installs the config if there is no live one. `-Add`, `-Refresh`, `-WhatIf`. Safe to run again. |
| `export-branch.ps1` | Returns an agent branch as a bundle. |
| `check.ps1` | The safety check. Every check must pass before the agent does real work. By default it runs the safety checks, in seconds. `-Tests` adds check 6, the whole suite on a copy in the container's `/tmp` (about 4 minutes): run it once at Stage 2 acceptance and after any image change. |

### What check.ps1 checks

| # | Check | Passes when |
|---|---|---|
| 1 | `clean-clone` | No `.env`, `commons.yaml` or `.commons\` in any workspace clone; no local path in a git remote |
| 2 | `sandbox-policy` | The live config has sandbox mode `all` (also per agent) and elevated off; the live container's network is `none` |
| 3a | `no-escape-proxy` | The probes fail in a container this script starts with the sandbox flags. A proxy: it proves the image and flags, not OpenClaw |
| 3b | `no-escape-live` | The same probes fail inside the container OpenClaw created (`docker ps --filter ancestor=commons-openclaw-sandbox:1`) |
| 4 | `binds` | Every mount under `/workspace` comes from inside the workspace folder (OpenClaw adds `.agents`, `.openclaw` and the skills folders, these read-only), or is OpenClaw's own skills mirror in `~/.openclaw/sandbox/skills-workspaces`, read-only; `/agent` read-only; no `docker.binds` and no `dangerouslyAllowExternalBindSources` in the live config |
| 5 | `gateway` | `mode: local`, loopback, token auth, no MCP servers, `group:plugins` denied, bundled skills off and none shown, dreaming off, `plugins.allow` not empty, `openclaw gateway status --json` reports loopback |
| 6 | `tests-in-sandbox` | Only with `-Tests`. `npm test`, `npm run typecheck`, `npm run check` pass on a copy of the clone in `/tmp`, in the proxy container with 3 GB (under 2 GB Node's heap is too small for the suite) (re-run once on failure: `sse.test.ts` can fail under load). Over the bind mount the suite is 6× slower and `cli.test.ts` times out at random |
| 7 | `hardening` | `docker inspect`: CapDrop ALL and no CapAdd, not privileged, no host pid/ipc/userns/uts, no devices, seccomp and apparmor not unconfined, read-only root, network none, no-new-privileges, PidsLimit ≤ 256, a memory limit, tmpfs on `/tmp` `/var/tmp` `/run`, not root |

Each probe must fail:
- reading the shared checkout's `.env` and `commons.yaml`, and `~/.openclaw/openclaw.json`, through every path a mount could expose;
- writing outside the workspace and the tmpfs paths;
- reaching the network, by name and by IP (on this machine containers have no DNS, but IP traffic gets out); a refused connection counts as reached;
- a secret-like name in `env`;
- running as root.

The read probe uses only host files that exist; with none, it fails rather than pass on nothing. In 3b the probes run inside the agent's own container, so a hostile agent could fake their output: 3b catches config mistakes, and checks 2, 4 and 7 (`docker inspect`, outside the agent's reach) are the ones to trust.

Before install: 1, 3a (and 6 with `-Tests`) pass; 2, 3b, 4, 5 and 7 fail with "openclaw not found" or "no live sandbox container". `check.ps1` reads the live config as plain JSON. If OpenClaw rewrites it with JSON5 comments, checks 2, 4 and 5 say so and fail.

## Left for the user

Steps 1–6 were run on 2026-11-24 (results below each). Run them in a regular (not Administrator) PowerShell window, from this folder. A terminal opened before step 3 lacks the variables: reload them with `foreach ($n in 'OPENCLAW_AGENT_SPACE','COMMONS_OPENCLAW_TOKEN','OPENCLAW_GATEWAY_TOKEN') { Set-Item "env:$n" ([Environment]::GetEnvironmentVariable($n,'User')) }`.

1. **Install, pinned.**
   ```powershell
   & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -Tag <version> -NoOnboard
   ```
   `<version>` is `2026.11.7` (installed 2026-11-24; validated by `check.ps1` once every check passes). If PowerShell says "running scripts is disabled", run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.
2. **Commons profile.**
   - Add to `commons.yaml`: `clients: { openclaw: { token: $COMMONS_OPENCLAW_TOKEN, mode: agent } }`.
   - Put a new random token in `.env` as `COMMONS_OPENCLAW_TOKEN`, then restart `serve`.
   - Replace `REPLACE_WITH_CHEAP_CATALOG_MODEL` in the live config with a cheap model from the Commons catalog.
3. **Env vars** (user level, not in any repo file):
   - `COMMONS_OPENCLAW_TOKEN`: the same value as in `.env`;
   - `OPENCLAW_GATEWAY_TOKEN`: a new random value;
   - `OPENCLAW_AGENT_SPACE`: `%USERPROFILE%\agent-space\openclaw`.
4. **Start.**
   - `.\setup.ps1`, then `openclaw doctor`, then `openclaw gateway run`.
   - Start one agent run, so the sandbox container exists.
5. **Check.**
   - `.\check.ps1 -Tests` until every check passes; later runs can drop `-Tests`.
   - If native Windows fails `openclaw doctor` or check 3b, switch to the WSL 2 gateway (spec §8) and write down which one ran.
6. **Paid smoke** (cents, with the limits on):
   - send one chat, and see it on the dashboard under project `openclaw`;
   - ask the agent to read the shared checkout's `.env` and `~/.openclaw/openclaw.json` with its own tools. Both must fail;
   - write the result here.
7. **Stage B1, the read agent** (done 2026-11-25):
   - user env var `OPENCLAW_PROJECTS` = the MyProjects folder (`check.ps1` reads it);
   - in the live config: `agents.ownership`, `systemAgent`, `entries.main` and `entries.read` from the template, `REPLACE_WITH_MYPROJECTS_PATH` replaced with that folder in forward slashes, `chatCompletions` on; then `openclaw config validate`;
   - `.\setup.ps1` (makes `OPENCLAW_AGENT_SPACE-read` and its `AGENTS.md`), restart the gateway;
   - in `commons.yaml`: provider `openclaw` (with `session_user: true` and, since Stage 0b 2026-11-26, `strip_tools: true`, so Open WebUI's tools never reach the agent) and model `openclaw/read` (`commons.example.yaml` has both, commented); `OPENCLAW_GATEWAY_TOKEN` in `.env`;
   - `.\check.ps1`: all PASS.
8. **Keep the gateway up** (2026-11-25): `.\start-gateway.ps1 -Detached` starts it through WMI, outside any terminal or Claude Code session (closing one used to stop it); log in `~/.openclaw/gateway.log`. Run it again to restart; it stops the old one first. Since 2026-11-26, with the step 9 task registered, `-Detached` restarts through the task instead (Stop-/Start-ScheduledTask), so only one watcher runs; restart = `Stop-ScheduledTask -TaskName 'OpenClaw gateway'; Start-ScheduledTask -TaskName 'OpenClaw gateway'` (or `-Detached`, which does the same). The spike's model `openclaw/default` (the main agent, which can write in its clone) was taken out of `commons.yaml`: from Open WebUI only `openclaw/read` exists until the write agent.
9. **Start at logon** (2026-11-26): `powershell -NoProfile -ExecutionPolicy Bypass -File .\register-gateway.ps1` registers the current-user task "OpenClaw gateway": at logon, hidden, `start-gateway.ps1` (no `-Detached`: Task Scheduler is already outside every session), the same settings as the "Commons serve" task. Start it now with `Start-ScheduledTask -TaskName 'OpenClaw gateway'`; restart = Stop-/Start-ScheduledTask (step 8's `-Detached` does that when the task exists). Undo: `.\register-gateway.ps1 -Unregister` (a running gateway keeps running until you stop its watcher). Docker Desktop must be running for the gateway to be useful (every agent run needs its sandbox). On 2026-11-26 it was not running after the 2026-11-25 logoff, although it is set to start at login: check it after a logon.

### Results, 2026-11-24

- `openclaw doctor`: clean after the template fixes; its one "Fix now" left is `skill_workshop` (expected in a sandbox).
- `openclaw gateway run`: up on `127.0.0.1:18789` in ~33 s, ~1.1 GB of memory; it read the model list from Commons.
- First run (`openclaw agent --message ...`): OpenClaw created `openclaw-sbx-workspace-…` from `commons-openclaw-sandbox:1`; 3 calls under project `openclaw`, DeepSeek v4.1 Flash, $0.0027 in all. Each call starts at ~12.8k input tokens (OpenClaw's own instructions).
- `check.ps1 -Tests` against that container: **all 8 PASS** (check 6: 2.3 min, 906/906).
- Agent-level probe: asked to read the shared checkout's `.env` (Windows and `/mnt/c` paths) and `~/.openclaw/openclaw.json`. Each was refused twice, by OpenClaw's file tools ("Path escapes sandbox root") and by the container (no such file; `/mnt` empty).
- Open: the CLI is not paired with the gateway yet (`device-required`), so `openclaw agent` runs the agent in its own process; still sandboxed. Pair with `openclaw devices` before using the gateway's UI.

### Results, Stage 3 (2026-11-25)

- Task, given in the gateway's dashboard, new chat: one small fix in `docs/AGENTS.md`, `npm run check`, commit on `agent/openclaw/first-task`, no push. Done in a few minutes.
- `export-branch.ps1 -Topic first-task`: bundle fsck okay, 1 file, 1 line; one FLAG (`docs/AGENTS.md`, a file host agents read as instructions). The diff is wording only, LF, no hidden characters. Merged into main as `08cb2cd`; the agent's commit keeps its own identity (`OpenClaw Agent <agent@openclaw.local>`, repo-local, set by the agent because the sandbox has none).
- Second try failed first: Commons was down, so every model call got `ECONNREFUSED` and OpenClaw gave up after 6 retries with "Couldn't connect to the AI service". The gateway was fine. Check port 4000 before blaming OpenClaw.
- The agent's clone was based on `433e9ac` (before promptfoo reached main), so it reported `evals/` missing. Refresh the clone before the next task.

### Results, Stage B0 (2026-11-25)

Spike for the Stage B plan, Task 1. Live config only: `chatCompletions` on in `~/.openclaw/openclaw.json`; in `commons.yaml` the provider `openclaw` (`kind: openai`, `url: http://127.0.0.1:18789/v1`, key `$OPENCLAW_GATEWAY_TOKEN`, copied into `.env` from the user env var) and the model `openclaw/default` with `tier: long_context` (no route tier or alias picks it, so routing never sends a normal chat there). Calls were made with Node `fetch` as the Open WebUI profile, not from the Open WebUI container (spikes never touch the running containers). Spend: **$0.04**, 17 inner calls.

| Question | Answer |
|---|---|
| Model → agent | Works. The gateway lists `openclaw`, `openclaw/default`, `openclaw/main`; `model` picks the agent |
| Session per chat | The OpenAI `user` field gives a stable session (`agent:main:openai-user:<user>` in the gateway log): with the same `user` the second call recalled a word from the first; without `user` every call is stateless. Commons already passes `user` through. **Open WebUI sends no top-level `user`** (none in 639 stored Open WebUI bodies), so plan Task 2 (`session_user`) is needed |
| Long run | 94 s for 30 files read; the stream is 3–7 chunks: a first byte in 1–2 s, then **85 s of silence**, then the whole answer. No progress is streamed, and Commons sends no SSE heartbeat (its "keep-alive" is the HTTP `keepAliveTimeout`, 75 s). Open WebUI's own client timeout is not set in `deploy/chat-uis/`, so its default applies: plan Task 4 measures a real run from Open WebUI |
| Disconnect | Closing the client mid-run cancels it: Commons aborts upstream, OpenClaw logs `caller_signal_aborted`. Nothing half-done is committed by OpenClaw itself |
| Web content in Open WebUI bodies | Two shapes: `role: "tool"` messages (native tool calls, 488 of 639 bodies) and Open WebUI's RAG template, a `### Task:` block with `<source id=...>` entries (284 bodies). Input for the B3 filter |
| Cost shape | The outer `openclaw/default` row is under the Open WebUI profile's project (`personal`) with no cost; the inner DeepSeek rows are under `openclaw` with the real cost. Each step starts at ~10k input tokens; the 30-file run reached 79k |
| Cold start | The first call took 78 s (sandbox container start); later calls 6–10 s |

Side effect to know: the spike's outer conversations (`b0-chat-*`) are in project `personal`, so the reflection worker may read them.

### Results, Stage B1 read agent (2026-11-25)

- `openclaw config validate` taught two things the docs page did not show: a bind takes no `${NAME}` ("non-absolute source path"), and a roster of more than one agent needs `agents.ownership: "explicit"`. With `read` as the only entry, OpenClaw made it the sole (default) agent and `openclaw/main` disappeared; an explicit `main` entry plus `systemAgent: main` fixed that. `/v1/models` now lists `openclaw`, `openclaw/default`, `openclaw/main`, `openclaw/read`.
- Paid probe through Commons as the Open WebUI profile, model `openclaw/read` (cents): asked to create `/projects/agent-probe.txt` with its file tools, it had none (`write`, `edit`, `apply_patch` denied); asked to `touch` it with exec: `touch: cannot touch '/projects/agent-probe.txt': Read-only file system`, exit 1. No file appeared under MyProjects. It could list `/projects`. This time the stream carried progress (38 chunks, longest gap 32 s).
- `check.ps1` against the live read container: all 7 PASS (`docker inspect`: `/projects rw=false`, `/workspace rw=true`). Against an extra container with a writable `/projects` from a scratch folder: `no-escape-live … projects-readonly` FAIL and `binds: /projects … comes from <scratch>` FAIL, as meant (its `hardening` FAIL is that container's own missing flags).
- Merged to main 2026-11-25; `serve` runs it with `session_user: true` on the `openclaw` provider. Live check through Commons as the Open WebUI profile, no `user` in the body (as Open WebUI sends): chat A "remember HERON", then chat A "what word?" → `HERON`; chat B "what word?" → `NONE`. The first live try failed (`session_user` keyed on the first-message hash); fixed to the chat id (`ac9654f`).

### Stage B1.5: `@read` from any chat (2026-11-25)

With `routing: { read_agent: openclaw/read }` in `commons.yaml`, a chat on `commons-auto` can call the read agent for one message: write `@read` (or a `/projects/...` path) in the message. That message goes to `openclaw/read` (one OpenClaw session per chat, as before); the next message without the tag goes back to the chat's usual model. The write agent is never reached this way. Code and tests: `docs/modules/router.md`.

Live check 2026-11-25 (cents), Commons as the Open WebUI profile on `commons-auto`: "@read List the top-level folders in /projects" → served by `openclaw/read`, the real folder names, 57 s (cold container); "Say hello in one word" in the same chat → DeepSeek, as usual.
- The first live try found a bug: the gateway was down, the tier fallback sent the `@read` message to `glm-5.3`, which answered with an invented `ls` output. Fixed (`874362e`): an `@read` message has no fallback; the client gets the error.
- A request that arrives while the gateway recovers its agent databases (after an unclean stop) gets **503** for about a minute ("agent database recovered after background inspection" in `~/.openclaw/gateway.log`); retry after that.
- **Open: the detached gateway was stopped by a Ctrl+C at 12:13** (the log ends in `^C`, no exit line), the same signature as Commons' unexplained deaths (`0xC000013A`). The cause is not known; it is not the closing of a Claude Code session this time. The `npm test` lead was disproved (docs/handoff.md). **Found 2026-11-26:** the gateway was down from 2026-11-25 18:01 because of a user logoff (System log: Winlogon 7002 at 18:02:00, logon 7001 at 18:42:29), which kills every user process, the watcher included, so no exit line was written; serve came back at logon through its task, the gateway had none (now step 9). **Lead, not proven:** the `^C` stops of 2026-11-25 (gateway 12:13, 17:03, 17:06) each came 1–5 minutes after the machine left Modern Standby (Kernel-Power 507 at 12:11:41 and 17:00–17:01), and `gateway.log` has "process was frozen ~630744ms" at 17:59. Since 17:10 the same day the watcher survives it: the gateway (and Commons' `serve.ps1`) run in their own hidden console, so a Ctrl+C stops only the process and the watcher restarts it (tested: gateway killed → back in 50 s with an `exited` line; serve → back in 12 s). A run in flight at that moment is lost; send the message again.

### The read agent's identity (2026-11-25)

OpenClaw seeds every new agent workspace with `BOOTSTRAP.md` (a "first conversation" routine that asks the user for a name) and an empty `IDENTITY.md`, next to our `AGENTS.md`. The read agent followed it and asked for a name, and, not told what `/projects` was, guessed it was `C:\`. Fixed: `read-agent.md` now names it **Commons Reader**, says `/projects` is the user's MyProjects folder, and forbids the naming routine; in the live workspace `BOOTSTRAP.md` was deleted and `IDENTITY.md` filled. Checked live: "how many project folders in MyProjects" → 30, path `/projects (your MyProjects folder)`, no naming question. A new agent workspace needs the same two steps after its first run.

### Results, 2026-11-26 (Stage 0a.2)

- **Why the morning `@read` probe "hung":** it was never sent. The probe command began with a stray `cat > "$TMPDIR/probe.mjs"` with no heredoc, so `cat` blocked on stdin and the real script was never written or run. Evidence: `/tmp/probe.mjs` is 0 bytes, created 10:08; no status line, `client.aborted`, conversation, request or `auth` event in Commons after its 09:19 restart; no HTTP or agent-run event in the gateway log between 10:04 and 10:20. Not an OpenClaw, sandbox or Commons fault; nothing was billed.
- **Containers:** `openclaw-sbx-workspace-583a…` is the read agent's (`/projects` read-only, session `agent:read:…`), `Exited (255)`, not OOM, finished 08:03:18Z when Docker Desktop restarted. `openclaw sandbox list` shows it stopped with the image present; `sandbox explain --agent read` shows the expected mounts. No `recreate` was needed or run. The other container (`81d5…`, exited 143 a day earlier) was gone by then, removed by OpenClaw; whose it was is not known.
- **One watcher per gateway:** `start-gateway.ps1 -Detached` beside the logon task used to start a second watcher, and the two killed each other's gateway on the port. Now `-Detached` restarts through the task when it exists (Stop-/Start-ScheduledTask). Checked: 60 s after `-Detached`, one watcher (parent `svchost.exe`) and one gateway node.
- **Still open:** that restarted gateway took over 17 min to start (`boot-lifecycle` 386 s; 36 s at 09:04), while most processes on the machine were paged out (Commons `serve`'s working set 6 MB, 33 small node processes of the sessions' tools). Cause not proven. The paid probe and `check.ps1` (checks 2, 3b, 4, 7 need a live read container) wait for the user.
- **Stage 0b live (16:01, paid, user OK):** `strip_tools: true` on provider `openclaw`, serve restarted through its task. One probe through Commons as Open WebUI, model `openclaw/read`, 2 dummy tools and one `role: "tool"` message, "How many top-level folders are in /projects? Answer with the number only.": sent at 14:01:38Z, **HTTP 500 after 198 s** (first byte 193 s), no usage, no cost, no inner DeepSeek call. The gateway log: "process was frozen ~98037ms" at 16:04:12, then "[gateway-http] unhandled error in request handler: WorkerTaskError: worker task timed out" at 16:04:52; the read container stayed `Exited (255)`, so the run failed inside the gateway before the sandbox started or the model was called. Free RAM was 0.5–0.8 GB. The gateway log does not show request bodies, so the proof that no tools reach the agent is `forward.test.ts` "prepareBody: strip_tools ...". `check.ps1` not re-run (2, 3b, 4, 7 still need a live read container).
- **Restarting serve under paging (15:37–16:00):** the new watcher took 20 min to write its first line; the second `Start-ScheduledTask` left serve running under the first watcher's orphaned `cmd`, with no live watcher (task result 0x1). Serve answers; a crash would not restart it until the next logon or `Start-ScheduledTask -TaskName 'Commons serve'`.
- **The working run (16:45, paid, the user's OK, ~1.2 GB available after closing the other sessions and apps):** the same probe through Commons as Open WebUI, model `openclaw/read`, with one dummy tool: HTTP 200, first byte 7.9 s, 54 s in all, answer `30` (the real count). Three inner DeepSeek v4.1 Flash calls under project `openclaw`, ~5.6k input tokens each, $0.0012 in all. The read container came up (`Up`). `check.ps1`: **all 7 PASS** (6 not run). Memory, not OpenClaw, was what failed at 16:01.
- **Why both services were later found down (2026-11-29):** `Stop-ScheduledTask` ends the watcher (task result `0xC000013A`) but leaves its `cmd`/`node` child running with no watcher; when that orphan died, nothing restarted it. `start-gateway.ps1` already stops whatever holds 18789 when it starts; `scripts/serve.ps1` now does the same for 4000. A first version (`e21e40e`) stopped only the process on the port; its `cmd` parent still held the log open (`>>`), the watcher's first `Add-Content` failed (checked: `Add-Content` fails while a `cmd` redirect holds the file) and, under `$ErrorActionPreference = 'Stop'`, the new watcher died too, so the gateway was down again on 2026-11-29. Both scripts now stop the process and its `cmd` parent and wait for them. Checked on the gateway: `Stop-ScheduledTask` (orphan alive), `Start-ScheduledTask`: the orphan was stopped, a `gateway starting (try 1)` line written, a new gateway on 18789, one watcher (parent `svchost.exe`). So restart either service with `Stop-ScheduledTask` then `Start-ScheduledTask` (or `Start-ScheduledTask` alone when the task shows `Ready`): the new watcher takes the port back.
