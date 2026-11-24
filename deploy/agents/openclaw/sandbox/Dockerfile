# The OpenClaw sandbox for Commons work: Node 24 (the host's major; Commons needs >= 22.18) and git, nothing else.
# OpenClaw starts it with network none, a read-only root, tmpfs on /tmp /var/tmp /run, all caps dropped (openclaw.json).
# Build: docker build -t commons-openclaw-sandbox:1 deploy/agents/openclaw/sandbox
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The base image's `node` user is uid 1000, gid 1000: the `user` in openclaw.json.
USER node
WORKDIR /workspace
