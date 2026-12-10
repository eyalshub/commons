# Security

Commons holds your provider keys and records your conversations, so its security model is deliberately small: everything stays on one machine, under one user.

## Model

- **Loopback only.** The gateway, the tool server and the dashboard listen on `127.0.0.1` and refuse any other address. Containers reach them through `host.docker.internal`.
- **Keys live in the environment.** `commons.yaml` names them as `$NAME`; they are read at start and never written to the database, the JSONL files, the logs or the dashboard.
- **Client credentials stop at the edge.** The key a client sends is dropped and replaced with the configured provider key. Client tokens are compared as hashes and never stored.
- **Masked before stored.** Every body is masked (configured keys and client tokens first, then pattern rules) before it is recorded.
- **Dashboard access.** A one-time link is swapped for a session cookie; the Host header is pinned. The link's token is in `<data_dir>/dashboard.token`, readable only by your user: anyone who can read that file can open the dashboard.
- **Tool server.** `/tools` always requires a client token, whatever `require_token` says.
- **Bounded spending.** A daily hard cap refuses new requests (403 `spend_cap`); dashboard actions that call a model have their own daily cap and ask first.
- **Untrusted text.** Web tool results are withheld from reflection, so fetched pages never become memories. The OpenClaw agent runs in a Docker sandbox with no network and read-only project clones.

## Out of scope

Commons is not built to be exposed on a network or shared between users. Running it behind a reverse proxy, on `0.0.0.0` or for several people is unsupported.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's **Report a vulnerability** (Security → Advisories) on this repository, with the version (`package.json`), the steps to reproduce and what you expected.
