import { test, expect, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 }); // each test spawns node, which can take several seconds on a busy Windows box
import { execFileSync, spawn, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfigText } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { Identity } from "../src/identity.ts";
import { MemoryStore, UNASSIGNED } from "../src/memory/store.ts";
import { RecordStore, type RequestRecord } from "../src/record.ts";
import { TurnTracker } from "../src/turns.ts";

const cli = join(process.cwd(), "src/cli.ts");
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_NO_WARNINGS: "1" }; // no provider keys; no node:sqlite ExperimentalWarning on Node 22, so stderr is only the CLI's own
const tmp = () => mkdtempSync(join(tmpdir(), "commons-cli-"));
type Run = { status: number; stdout: string; stderr: string };

function run(cwd: string, ...args: string[]): Run {
  try {
    return { status: 0, stdout: execFileSync("node", [cli, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (e) {
    const r = e as SpawnSyncReturns<string>;
    return { status: r.status ?? -1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  }
}

/** A config whose data_dir is the temp dir itself, one priced model, a literal fake key. */
function configWith(dir: string): string {
  const path = join(dir, "commons.yaml");
  writeFileSync(
    path,
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value }\nmodels:\n  - { name: claude-sonnet-5, provider: anthropic, tier: balanced, price: { in: 2, out: 10, cache_read: 0.2, cache_write: 2.5 } }\nmemory: { enabled: false }\n`,
  );
  return path;
}

/** Two conversations; the newer one has a priced row, an unpriced model and a commons row with a reported cost. */
function seed(dir: string) {
  const db = openDb(join(dir, "commons.db"));
  const conv = db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at, request_count) values (?, 'k', 'claude_code', ?, ?, 2)");
  conv.run("conv_old", "2026-10-19T10:00:00Z", "2026-10-19T10:05:00Z");
  conv.run("conv_new", "2026-10-20T10:00:00Z", "2026-10-20T10:05:00Z");
  const req = db.prepare(
    "insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, cost_usd, duration_ms) values (?, ?, ?, ?, 'messages', ?, ?, ?, 'anthropic', 1, ?, ?, ?, ?, ?, 1)",
  );
  req.run("rq1", "conv_old", 1, "2026-10-19T10:00:00Z", "client", "claude-sonnet-5", "claude-sonnet-5", 10, 10, 0, 0, null);
  req.run("rq2", "conv_new", 1, "2026-10-20T10:00:00Z", "client", "claude-sonnet-5", "claude-sonnet-5", 1000, 200, 9000, 500, null);
  req.run("rq3", "conv_new", 2, "2026-10-20T10:01:00Z", "client", "mystery-9", "mystery-9", 1000, 200, 9000, 500, null);
  req.run("rq4", "conv_new", 3, "2026-10-20T10:02:00Z", "commons", "claude-sonnet-5", "claude-sonnet-5", 1000, 200, 9000, 500, 0.25);
  db.close();
}

test("cli: init writes commons.yaml and refuses to overwrite", () => {
  const dir = tmp();
  const first = run(dir, "init");
  expect(first.status).toBe(0);
  expect(readFileSync(join(dir, "commons.yaml"), "utf8")).toBe(defaultConfigText(env));
  writeFileSync(join(dir, "commons.yaml"), "port: 1\n");
  const second = run(dir, "init");
  expect(second.status).toBe(1);
  expect(second.stderr).toMatch(/commons\.yaml already exists/);
  expect(readFileSync(join(dir, "commons.yaml"), "utf8")).toBe("port: 1\n");
});

test("cli: cost --last prints a table with one line per request and both totals", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "cost", "--last");
  expect(r.status).toBe(0);
  const lines = r.stdout.trim().split("\n");
  expect(lines.filter((l) => /^\s*[123]\s+/.test(l))).toHaveLength(3); // conv_new, not conv_old
  expect(r.stdout).toMatch(/2\s+mystery-9.*unknown/);
  expect(r.stdout).toMatch(/agent\s+\$0\.007050/);
  expect(r.stdout).toMatch(/overhead\s+\$0\.250000/);
});

test("cli: cost --last picks the latest client request, not a newer reflection call on another conversation", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const db = openDb(join(dir, "commons.db"));
  // reflection's own call is recorded on the client conversation and moves its last_at
  db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms) values ('rq5', 'conv_old', 2, '2026-10-21T10:00:00Z', 'messages', 'commons', 'reflection', 'claude-sonnet-5', 'claude-sonnet-5', 'anthropic', 0, 1)").run();
  db.prepare("update conversations set last_at = '2026-10-21T10:00:00Z' where id = 'conv_old'").run();
  db.close();
  const r = run(dir, "cost", "--last");
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/2\s+mystery-9/); // conv_new
});

test("cli: cost <conversation> with overrides prices every row at the given rates", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "cost", "conv_new", "--input", "1", "--output", "1", "--cache-read", "1", "--cache-write", "1");
  expect(r.status).toBe(0);
  expect(r.stdout).not.toMatch(/unknown/);
  expect(r.stdout).toMatch(/agent\s+\$0\.021400/); // two client rows at 10700 tokens × $1/M each
  expect(r.stdout).toMatch(/overhead\s+\$0\.250000/); // the reported cost still wins
  const missing = run(dir, "cost", "conv_missing");
  expect(missing.status).toBe(1);
  expect(missing.stderr).toMatch(/conv_missing/);
});

test("cli: check runs the marker script", () => {
  const dir = tmp();
  expect(run(dir, "check").status).toBe(0);
  mkdirSync(join(dir, "src"));
  const marker = Buffer.from("RVJBLQ==", "base64").toString() + "1234"; // built at runtime so this file never contains it
  writeFileSync(join(dir, "src/x.ts"), `// see ${marker}`);
  const r = run(dir, "check");
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/src[\\/]x\.ts/);
});

test("cli: serve with a missing key exits 1 naming the variable before listening", () => {
  const dir = tmp();
  writeFileSync(join(dir, "commons.yaml"), `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: $COMMONS_TEST_MISSING_KEY }\n`);
  const r = run(dir, "serve");
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/providers\.anthropic\.key: \$COMMONS_TEST_MISSING_KEY is not set/);
  expect(r.stdout).not.toMatch(/listening/);
  expect(existsSync(join(dir, "commons.db"))).toBe(false);
});

test("cli: serve listens, prints the two env lines and the settings snippet, and answers /health", async () => {
  const dir = tmp();
  const config = configWith(dir);
  const child = spawn("node", [cli, "serve", "--config", config], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (c) => {
      out += c;
      const m = /commons listening on http:\/\/localhost:(\d+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    child.on("exit", (code) => reject(new Error(`exited ${code}`)));
  });
  try {
    expect(port).not.toBe("0");
    await new Promise((r) => setTimeout(r, 200));
    expect(out).toContain(`ANTHROPIC_BASE_URL=http://localhost:${port}`);
    expect(out).toContain(`OPENAI_BASE_URL=http://localhost:${port}/v1`);
    expect(out).toContain(`"ANTHROPIC_CUSTOM_HEADERS": "x-commons-project: <name>"`);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(await res.json()).toEqual({ ok: true });
    expect(existsSync(join(dir, "commons.db"))).toBe(true);
  } finally {
    child.kill();
  }
});

test("cli: an unknown flag exits 2 with the usage line and no stack trace", () => {
  const dir = tmp();
  for (const args of [["cost", "--cache_read", "1"], ["--help"]]) {
    const r = run(dir, ...args);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^usage: commons init/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }
});

test("cli: a bad number names the flag as typed", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "cost", "--last", "--input", "abc");
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/--input: abc is not a number/);
});

test("cli: cost without a database fails and creates nothing", () => {
  const dir = tmp();
  configWith(dir);
  const r = run(dir, "cost", "--last");
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/no recordings yet/);
  expect(existsSync(join(dir, "trajectories"))).toBe(false);
});

test("cli: cost --last works in a shell without the provider key", () => {
  const dir = tmp();
  writeFileSync(
    join(dir, "commons.yaml"),
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: $COMMONS_TEST_MISSING_KEY }\nmodels:\n  - { name: claude-sonnet-5, provider: anthropic, tier: balanced, price: { in: 2, out: 10, cache_read: 0.2, cache_write: 2.5 } }\nmemory: { enabled: false }\n`,
  );
  seed(dir);
  const r = run(dir, "cost", "--last");
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("");
  expect(r.stdout).toMatch(/agent\s+\$0\.00/);
});

test("cli: serve on a port in use prints one line and exits 1", async () => {
  const dir = tmp();
  const blocker = createNetServer().listen(0, "127.0.0.1");
  await new Promise((r) => blocker.once("listening", r));
  const port = (blocker.address() as { port: number }).port;
  writeFileSync(join(dir, "commons.yaml"), `port: ${port}\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value }\nmemory: { enabled: false }\n`);
  try {
    const r = run(dir, "serve");
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toBe(`port ${port} is in use`);
    expect(r.stdout).not.toMatch(/listening/);
  } finally {
    blocker.close();
  }
});

/** Memory on, a fast-tier judge model whose key is not in the environment, no embedding provider. */
function memoryConfig(dir: string): void {
  writeFileSync(
    join(dir, "commons.yaml"),
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: $COMMONS_TEST_MISSING_KEY }\nmodels:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast }\n`,
  );
}
const idOf = (out: string) => /mem_[0-9a-f]{16}/.exec(out)![0];
const add = (dir: string, ...args: string[]) => run(dir, "memory", "add", "--kind", "fact", ...args);

test("cli: memory add --global then list shows it; add without --project/--global exits 2 with usage", () => {
  const dir = tmp();
  memoryConfig(dir);
  const a = add(dir, "--title", "deploy window", "--content", "deploys happen on Tuesdays", "--global");
  expect(a.status).toBe(0);
  expect(a.stdout).toMatch(/^created mem_[0-9a-f]{16}/);
  const l = run(dir, "memory", "list");
  expect(l.stdout.trim()).toMatch(new RegExp(`^${idOf(a.stdout)}  active  fact  global  [0-9]{4}-[0-9]{2}-[0-9]{2}  deploy window: deploys happen on Tuesdays$`));
  const bad = add(dir, "--title", "x", "--content", "y");
  expect(bad.status).toBe(2);
  expect(bad.stderr).toMatch(/^usage: commons/);
  expect(run(dir, "memory", "list").stdout.trim().split("\n")).toHaveLength(1);
});

test("cli: memory add twice with the same text → second prints unchanged", () => {
  const dir = tmp();
  memoryConfig(dir);
  const first = add(dir, "--title", "deploy window", "--content", "Tuesdays", "--project", "shop");
  const second = add(dir, "--title", "deploy window", "--content", "Tuesdays", "--project", "shop");
  expect(second.status).toBe(0);
  expect(second.stdout).toMatch(new RegExp(`^unchanged ${idOf(first.stdout)}`));
});

test("cli: memory add with the same title and a different value, no provider key → silent judge, created as a second row", () => {
  const dir = tmp();
  memoryConfig(dir);
  add(dir, "--title", "deploy window", "--content", "deploys happen on Tuesdays", "--global");
  const second = add(dir, "--title", "deploy window", "--content", "deploys happen on Thursdays", "--global");
  expect(second.status).toBe(0);
  expect(second.stdout).toMatch(/^created mem_[0-9a-f]{16}  judge: silent$/m);
  expect(run(dir, "memory", "list").stdout.trim().split("\n")).toHaveLength(2);
});

test("cli: memory show prints the audit trail; delete removes; restore after a supersede swaps back", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global").stdout);
  const show = run(dir, "memory", "show", id);
  expect(show.status).toBe(0);
  expect(show.stdout).toMatch(/^state: active$/m);
  expect(show.stdout).toMatch(/^recorded_by: null$/m); // the user: never rendered as "shared by"
  expect(show.stdout).toMatch(/^audit:\n\S+  insert/m);
  const db = openDb(join(dir, "commons.db"));
  const { superseded } = new MemoryStore(db, (t) => t).supersede(id, { kind: "fact", title: "deploy window", content: "Thursdays", project: null }, null, "conflict");
  db.close();
  const r = run(dir, "memory", "restore", superseded.id);
  expect(r.status).toBe(0);
  expect(run(dir, "memory", "show", id).stdout).toMatch(/^content: Tuesdays$/m);
  expect(run(dir, "memory", "show", superseded.id).stdout).toMatch(/^content: Thursdays$/m);
  expect(run(dir, "memory", "delete", id).status).toBe(0);
  expect(run(dir, "memory", "list").stdout).toBe("");
  const gone = run(dir, "memory", "show", id);
  expect(gone.status).toBe(1);
  expect(gone.stderr).toMatch(new RegExp(`memory ${id} not found`));
});

test("cli: memory move --project shop then list --project shop", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global").stdout);
  expect(run(dir, "memory", "list", "--project", "shop").stdout).toBe("");
  expect(run(dir, "memory", "move", id, "--project", "shop").status).toBe(0);
  expect(run(dir, "memory", "list", "--project", "shop").stdout).toMatch(new RegExp(`^${id}  active  fact  shop  `));
  expect(run(dir, "memory", "list", "--global").stdout).toBe("");
  expect(run(dir, "memory", "move", id).status).toBe(2);
});

test("cli: memory search finds by keyword without any provider key", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "deploys happen on Tuesdays", "--project", "shop").stdout);
  add(dir, "--title", "editor", "--content", "the team uses tabs", "--global");
  const s = run(dir, "memory", "search", "tuesdays", "--project", "shop");
  expect(s.status).toBe(0);
  expect(s.stdout.trim().split("\n")).toEqual([expect.stringMatching(new RegExp(`^${id}  active  fact  shop  `))]);
  expect(run(dir, "memory", "search", "tuesdays").stdout).toBe(""); // no project: global only
});

test("cli: memory list --unassigned shows only _unassigned rows", () => {
  const dir = tmp();
  memoryConfig(dir);
  add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global");
  const db = openDb(join(dir, "commons.db"));
  const loose = new MemoryStore(db, (t) => t).insert({ kind: "fact", title: "loose", content: "no project yet", project: UNASSIGNED }, null);
  db.close();
  const l = run(dir, "memory", "list", "--unassigned");
  expect(l.stdout.trim().split("\n")).toEqual([expect.stringMatching(new RegExp(`^${loose.id}  active  fact  _unassigned  `))]);
  expect(run(dir, "memory", "list", "--state", "superseded").stdout).toBe("");
  expect(run(dir, "memory", "list", "--state", "gone").status).toBe(1);
});

test("cli: memory delete then restore brings back the live row and its history; restore of a never-deleted id exits 1", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "Tuesdays", "--project", "shop").stdout);
  const db = openDb(join(dir, "commons.db"));
  const { superseded } = new MemoryStore(db, (t) => t).supersede(id, { kind: "fact", title: "deploy window", content: "Thursdays", project: "shop" }, null, "conflict");
  db.close();
  const listed = run(dir, "memory", "list").stdout;
  expect(run(dir, "memory", "delete", id).status).toBe(0);
  const r = run(dir, "memory", "restore", id);
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(new RegExp(`^undeleted ${id} ${superseded.id}$`, "m"));
  expect(run(dir, "memory", "list").stdout).toBe(listed);
  expect(run(dir, "memory", "search", "thursdays", "--project", "shop").stdout).toMatch(new RegExp(`^${id}  active`));
  const never = run(dir, "memory", "restore", "mem_0000000000000000");
  expect(never.status).toBe(1);
  expect(never.stderr.trim()).toMatch(/^memory mem_0000000000000000 not found/);
});

test("cli: memory move refuses a superseded row and _unassigned; add refuses _unassigned and an impossible date", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global").stdout);
  const db = openDb(join(dir, "commons.db"));
  const { superseded } = new MemoryStore(db, (t) => t).supersede(id, { kind: "fact", title: "deploy window", content: "Thursdays", project: null }, null, "conflict");
  db.close();
  const m = run(dir, "memory", "move", superseded.id, "--project", "shop");
  expect(m.status).toBe(1);
  expect(m.stderr.trim()).toBe(`memory ${superseded.id} is superseded; move the live row, its history follows`);
  for (const r of [run(dir, "memory", "move", id, "--project", "_unassigned"), add(dir, "--title", "x", "--content", "y", "--project", "_unassigned")]) {
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--project: _unassigned is reserved/);
  }
  const bad = add(dir, "--title", "x", "--content", "y", "--global", "--from", "2026-02-30");
  expect(bad.status).toBe(1);
  expect(bad.stderr).toMatch(/--from: 2026-02-30 is not a YYYY-MM-DD date/);
  expect(run(dir, "memory", "list").stdout.trim().split("\n")).toHaveLength(2);
});

test("cli: memory add --from a future date with a new title stores it scheduled", () => {
  const dir = tmp();
  memoryConfig(dir);
  const a = add(dir, "--title", "code freeze", "--content", "starts in 2099", "--global", "--from", "2099-01-01");
  expect(a.status).toBe(0);
  expect(run(dir, "memory", "list").stdout).toMatch(new RegExp(`^${idOf(a.stdout)}  scheduled  fact  global  2099-01-01  `));
});

test("cli: memory list on a database locked by another writer exits 1 with one line, no stack trace", () => {
  const dir = tmp();
  memoryConfig(dir);
  add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global");
  const db = openDb(join(dir, "commons.db"));
  db.exec("begin exclusive");
  try {
    const r = run(dir, "memory", "list");
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toMatch(/^database is locked$/);
  } finally {
    db.exec("rollback");
    db.close();
  }
});

test("cli: cost on a database locked by another writer exits 1 with one line, no stack trace", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const db = openDb(join(dir, "commons.db"));
  db.exec("begin exclusive");
  try {
    const r = run(dir, "cost", "--last");
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toMatch(/^database is locked$/);
  } finally {
    db.exec("rollback");
    db.close();
  }
});

/** A local Anthropic-shaped provider answering every messages call with `text`. */
async function mockProvider(text: string) {
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Memory on, one fast model on the mock provider; `key` may be a $VARIABLE. */
function reflectConfig(dir: string, url: string, key = "fake-key-value", enabled = true): string {
  const path = join(dir, "commons.yaml");
  writeFileSync(
    path,
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: ${key}, url: "${url}" }\nmodels:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast }\nmemory: { enabled: ${enabled} }\n`,
  );
  return path;
}

/** One conversation with one completed turn, recorded the way the request path does. */
function seedConversation(dir: string, id: string, at: string) {
  const db = openDb(join(dir, "commons.db"));
  const store = new RecordStore(db, { trajectoriesDir: join(dir, "trajectories"), storeBodies: "full", maskSecrets: true, ownSecrets: [] });
  const identity: Identity = { conversationId: id, conversationKey: "k".repeat(64), sessionId: "s", client: "claude_code", clientVersion: "2.0.1", project: "shop" };
  const rec: RequestRecord = {
    identity, at, endpoint: "messages", origin: "client", requestedModel: "claude-haiku-5", servedModel: "claude-haiku-5", servedProvider: "anthropic", stream: false,
    requestBody: { messages: [] }, responseBody: { content: [{ type: "text", text: "Noted." }], stop_reason: "end_turn" }, delta: { kind: "user_text", text: "we deploy on host alpha" },
    usage: { input: 1, output: 1, cache_read: null, cache_write: null }, costUsd: null, firstByteMs: null, durationMs: 10, stopReason: "end_turn", error: null,
  };
  const { requestId, seq } = store.write(rec);
  new TurnTracker(store).apply(id, requestId, seq, { kind: "user_text", text: "we deploy on host alpha" }, { text: "Noted.", toolCalls: [], stopReason: "end_turn" });
  db.close();
}

const runAsync = (cwd: string, ...args: string[]) =>
  new Promise<Run>((resolve) => {
    const child = spawn("node", [cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status: status ?? -1, stdout, stderr }));
  });

const MEMORY_REPLY = JSON.stringify({ memories: [{ kind: "fact", title: "Deploy host", content: "Deploys run on host alpha" }] });
const QUIET = "2026-01-01T10:00:00.000Z";

test("cli: reflect --now <id> saves the mocked memories, prints the run line, and the rows have source_conversation_id", async () => {
  const dir = tmp();
  const mock = await mockProvider(MEMORY_REPLY);
  try {
    reflectConfig(dir, mock.url);
    seedConversation(dir, "cv_cli", new Date().toISOString()); // not quiet: --now ignores that
    const r = await runAsync(dir, "reflect", "--now", "cv_cli");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("cv_cli  turns 1-1  returned 1  saved 1  unchanged 0  failed 0  ok\npromoted 0  from schedule 0  expired 0  failed 0\n");
    const db = openDb(join(dir, "commons.db"));
    expect(new MemoryStore(db, (t) => t).list({})).toEqual([expect.objectContaining({ title: "Deploy host", project: "shop", source_conversation_id: "cv_cli", confidence: 55, recorded_by: null })]);
    expect(db.prepare("select conversation_id, purpose from requests where origin = 'commons'").all()).toEqual([{ conversation_id: "cv_cli", purpose: "reflection" }]);
    db.close();
  } finally {
    mock.close();
  }
});

test("cli: reflect with no quiet conversation prints nothing to reflect after the maintenance line", async () => {
  const dir = tmp();
  reflectConfig(dir, "http://127.0.0.1:9");
  seedConversation(dir, "cv_busy", new Date().toISOString());
  const r = await runAsync(dir, "reflect");
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("promoted 0  from schedule 0  expired 0  failed 0\nnothing to reflect\n");
});

test("cli: reflect runs maintenance: a due parentless scheduled row is active afterwards", async () => {
  const dir = tmp();
  const mock = await mockProvider(JSON.stringify({ memories: [] }));
  try {
    reflectConfig(dir, mock.url);
    seedConversation(dir, "cv_quiet", QUIET);
    const db = openDb(join(dir, "commons.db"));
    const row = new MemoryStore(db, (t) => t).insert({ kind: "fact", title: "Office", content: "Berlin", project: null, valid_from: "2026-01-02" }, null, "scheduled");
    db.close();
    const r = await runAsync(dir, "reflect");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("promoted 0  from schedule 1  expired 0  failed 0\ncv_quiet  turns 1-1  returned 0  saved 0  unchanged 0  failed 0  ok\n");
    const after = openDb(join(dir, "commons.db"));
    const store = new MemoryStore(after, (t) => t);
    expect(store.get(row.id)).toBeUndefined();
    expect(store.list({ state: "active" })).toEqual([expect.objectContaining({ title: "Office", content: "Berlin" })]);
    after.close();
  } finally {
    mock.close();
  }
});

test("cli: reflect --now on an unknown id exits 1; without a database exits 1; memory disabled exits 1", async () => {
  const dir = tmp();
  reflectConfig(dir, "http://127.0.0.1:9");
  const none = await runAsync(dir, "reflect");
  expect(none.status).toBe(1);
  expect(none.stderr.trim()).toBe(`no conversations recorded in ${join(dir, "commons.db")}`);
  expect(existsSync(join(dir, "commons.db"))).toBe(false);
  seedConversation(dir, "cv_one", QUIET);
  const unknown = await runAsync(dir, "reflect", "--now", "cv_nope");
  expect(unknown.status).toBe(1);
  expect(unknown.stderr.trim()).toBe("conversation cv_nope not found");
  reflectConfig(dir, "http://127.0.0.1:9", "fake-key-value", false);
  const off = await runAsync(dir, "reflect");
  expect(off.status).toBe(1);
  expect(off.stderr.trim()).toBe("memory is disabled in commons.yaml");
  expect((await runAsync(dir, "reflect", "extra")).status).toBe(2);
});

test("cli: reflect when the reflection model's key variable is unset exits 1 naming it", async () => {
  const dir = tmp();
  reflectConfig(dir, "http://127.0.0.1:9", "$COMMONS_TEST_REFLECT_KEY");
  seedConversation(dir, "cv_one", QUIET);
  const r = await runAsync(dir, "reflect");
  expect(r.status).toBe(1);
  expect(r.stderr.trim()).toBe("memory.reflection_model claude-haiku-5: $COMMONS_TEST_REFLECT_KEY is not set");
});

test("cli: plain reflect lists each parked conversation after its runs", async () => {
  const dir = tmp();
  reflectConfig(dir, "http://127.0.0.1:9");
  seedConversation(dir, "cv_p", QUIET);
  const db = openDb(join(dir, "commons.db"));
  db.prepare("update conversations set last_failure = 'save' where id = 'cv_p'").run();
  db.close();
  const r = await runAsync(dir, "reflect");
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("promoted 0  from schedule 0  expired 0  failed 0\nnothing to reflect\nparked cv_p  last_failure save\n");
});

test("cli: reflect on a conversation claimed by another process: --now exits 1, the loop skips it and reflects the rest", async () => {
  const dir = tmp();
  const mock = await mockProvider(JSON.stringify({ memories: [] }));
  try {
    reflectConfig(dir, mock.url);
    seedConversation(dir, "cv_held", QUIET);
    seedConversation(dir, "cv_free", "2026-01-01T11:00:00.000Z");
    const db = openDb(join(dir, "commons.db"));
    const since = new Date().toISOString();
    db.prepare("update conversations set reflecting_since = ? where id = 'cv_held'").run(since);
    db.close();
    const now = await runAsync(dir, "reflect", "--now", "cv_held");
    expect(now.status).toBe(1);
    expect(now.stderr.trim()).toBe("conversation cv_held is being reflected");
    const loop = await runAsync(dir, "reflect");
    expect(loop.status).toBe(0);
    expect(loop.stdout).toBe("promoted 0  from schedule 0  expired 0  failed 0\ncv_free  turns 1-1  returned 0  saved 0  unchanged 0  failed 0  ok\n");
    const after = openDb(join(dir, "commons.db"));
    expect(after.prepare("select id, reflecting_since from conversations order by id").all()).toEqual([{ id: "cv_free", reflecting_since: null }, { id: "cv_held", reflecting_since: since }]);
    after.close();
  } finally {
    mock.close();
  }
});

test("cli: a keyless reflection provider is allowed only as a local openai server (url): reflect accepts it; serve and reflect refuse a keyless anthropic one", async () => {
  const dir = tmp();
  const path = join(dir, "commons.yaml");
  const yaml = (provider: string) =>
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  local: ${provider}\nmodels:\n  - { name: llama, provider: local, tier: fast }\nmemory: { enabled: true, reflection_model: llama, judge_model: llama }\n`;
  seedConversation(dir, "cv_busy", new Date().toISOString());
  writeFileSync(path, yaml('{ kind: openai, url: "http://127.0.0.1:9/v1" }'));
  expect(await runAsync(dir, "reflect")).toMatchObject({ status: 0, stdout: "promoted 0  from schedule 0  expired 0  failed 0\nnothing to reflect\n" });
  writeFileSync(path, yaml("{ kind: anthropic }"));
  const refused = "memory.reflection_model llama: providers.local.key is not set\n";
  expect(await runAsync(dir, "reflect")).toMatchObject({ status: 1, stderr: refused });
  expect(await runAsync(dir, "serve", "--config", path)).toMatchObject({ status: 1, stderr: refused });
});

test("cli: reflect --now when the mock returns garbage twice prints failure parse and exits 0; the raw reply file exists", async () => {
  const dir = tmp();
  const mock = await mockProvider("I would rather not.");
  try {
    reflectConfig(dir, mock.url);
    seedConversation(dir, "cv_bad", QUIET);
    const r = await runAsync(dir, "reflect", "--now", "cv_bad");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n")[0]).toBe("cv_bad  turns 1-1  returned 0  saved 0  unchanged 0  failed 0  failure parse");
    expect(readFileSync(join(dir, "reflection-failures", "cv_bad-1.txt"), "utf8")).toBe("I would rather not.");
  } finally {
    mock.close();
  }
});

test("cli: serve with memory enabled starts the worker (maintenance log line on stderr at start)", async () => {
  const dir = tmp();
  const config = reflectConfig(dir, "http://127.0.0.1:9");
  const child = spawn("node", [cli, "serve", "--config", config], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  try {
    const line = await new Promise<string>((resolve, reject) => {
      child.stderr.on("data", (c) => {
        err += c;
        const m = /^\{.*"savedFromSchedule".*\}$/m.exec(err);
        if (m) resolve(m[0]);
      });
      child.on("exit", (code) => reject(new Error(`exited ${code}: ${err}`)));
    });
    expect(JSON.parse(line)).toEqual({ promoted: 0, savedFromSchedule: 0, expired: 0, failed: 0, embedded: 0 });
  } finally {
    child.kill();
  }
});

/** Answers Anthropic and OpenAI bodies; every usage field present, so the rows are priceable. */
async function compareProvider() {
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url!.endsWith("/chat/completions"))
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "openai says hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      res.end(JSON.stringify({ content: [{ type: "text", text: "anthropic says hi" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Two priced anthropic models and one openai model on the mock; `openaiKey` may be a $VARIABLE. */
function compareConfig(dir: string, url: string, openaiKey = "fake-key-value"): void {
  writeFileSync(
    join(dir, "commons.yaml"),
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value, url: "${url}" }\n  openai: { kind: openai, key: ${openaiKey}, url: "${url}/v1" }\n` +
      `models:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast, price: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } }\n  - { name: claude-sonnet-5, provider: anthropic, tier: balanced, price: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } }\n  - { name: gpt-5-mini, provider: openai, tier: fast }\nmemory: { enabled: false }\n`,
  );
}

const dbRows = <T>(dir: string, sql: string, ...params: string[]) => {
  const db = openDb(join(dir, "commons.db"));
  const rows = db.prepare(sql).all(...params) as T[];
  db.close();
  return rows;
};
const requestOf = (dir: string, conv: string) => dbRows<{ id: string }>(dir, "select id from requests where conversation_id = ? and origin = 'client'", conv)[0]!.id;
const ownRows = (dir: string) => dbRows<{ n: number }>(dir, "select count(*) as n from requests where origin = 'commons'")[0]!.n;

test("cli: compare --request <id> --models a,b prints the header and one line per model; rows share a compare_group", async () => {
  const mock = await compareProvider();
  const dir = tmp();
  compareConfig(dir, mock.url);
  seedConversation(dir, "cv_one", QUIET);
  const r = await runAsync(dir, "compare", "--request", requestOf(dir, "cv_one"), "--models", "claude-haiku-5,claude-sonnet-5");
  mock.close();
  expect(r.status).toBe(0);
  const lines = r.stdout.trim().split("\n");
  expect(lines[0]).toMatch(/^compare cmp_[0-9a-f]{16}  conversation cv_one$/);
  expect(lines[1]).toMatch(/^model\s+provider/);
  expect(lines[2]).toMatch(/^claude-haiku-5\s+anthropic\s+\d+\s+10\s+5\s+\$0\.000035\s+anthropic says hi$/);
  expect(lines[3]).toMatch(/^claude-sonnet-5\s/);
  const groups = dbRows<{ compare_group: string; purpose: string }>(dir, "select compare_group, purpose from requests where origin = 'commons'");
  expect(groups).toHaveLength(2);
  expect(new Set(groups.map((g) => g.compare_group))).toEqual(new Set([lines[0]!.split(" ")[1]]));
  expect(groups.every((g) => g.purpose === "compare")).toBe(true);
});

test("cli: compare --prompt-file f --models a works on a fresh data_dir (rows under cv_commons)", async () => {
  const mock = await compareProvider();
  const dir = tmp();
  compareConfig(dir, mock.url);
  writeFileSync(join(dir, "prompt.txt"), "say hi\n");
  const r = await runAsync(dir, "compare", "--prompt-file", "prompt.txt", "--models", "gpt-5-mini", "--max-tokens", "64");
  mock.close();
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/conversation cv_commons/);
  expect(r.stdout).toMatch(/gpt-5-mini\s+openai.*unknown\s+openai says hi/);
  expect(dbRows<{ conversation_id: string }>(dir, "select conversation_id from requests")).toEqual([{ conversation_id: "cv_commons" }]);
});

test("cli: after compare, cost <conv> shows the compare rows in overhead and cost --last still lands on the latest client conversation (Review Focus 5)", async () => {
  const mock = await compareProvider();
  const dir = tmp();
  compareConfig(dir, mock.url);
  seedConversation(dir, "cv_old", "2026-01-01T10:00:00.000Z");
  seedConversation(dir, "cv_new", "2026-01-02T10:00:00.000Z");
  const r = await runAsync(dir, "compare", "--request", requestOf(dir, "cv_old"), "--models", "claude-haiku-5,claude-sonnet-5");
  mock.close();
  expect(r.status).toBe(0);
  const old = run(dir, "cost", "cv_old");
  expect(old.stdout).toMatch(/overhead\s+\$0\.000070/);
  expect(old.stdout.split("\n").filter((l) => /^\s*[123]\s+/.test(l))).toHaveLength(3);
  const last = run(dir, "cost", "--last");
  expect(last.stdout.split("\n").filter((l) => /^\s*\d+\s+claude/.test(l))).toHaveLength(1); // cv_new's one client row
  expect(last.stdout).toMatch(/overhead\s+\$0\.000000/);
  expect(dbRows<{ turn_count: number }>(dir, "select turn_count from conversations where id = 'cv_old'")).toEqual([{ turn_count: 1 }]);
});

test("cli: compare usage errors exit 2: no --models, both sources, neither source, --max-tokens 0, 1.5, 0x10, 1e3", () => {
  const dir = tmp();
  compareConfig(dir, "http://127.0.0.1:9");
  writeFileSync(join(dir, "p.txt"), "hi");
  const cases = [
    ["--request", "rq_x"],
    ["--models", "claude-haiku-5", "--request", "rq_x", "--prompt-file", "p.txt"],
    ["--models", "claude-haiku-5"],
    ...["0", "1.5", "0x10", "1e3"].map((n) => ["--models", "claude-haiku-5", "--prompt-file", "p.txt", "--max-tokens", n]),
  ];
  for (const args of cases) {
    const r = run(dir, "compare", ...args);
    expect(r.status, args.join(" ")).toBe(2);
    expect(r.stderr).toMatch(/^usage: commons/);
  }
});

test("cli: compare refusals exit 1 with the message, no row written: unknown request, format mismatch, empty prompt file, a model's key unset", () => {
  const dir = tmp();
  compareConfig(dir, "http://127.0.0.1:9");
  const nodb = run(dir, "compare", "--request", "rq_nope", "--models", "claude-haiku-5");
  expect([nodb.status, nodb.stderr.trim()]).toEqual([1, `no conversations recorded in ${join(dir, "commons.db")}`]);
  seedConversation(dir, "cv_one", QUIET);
  const unknown = run(dir, "compare", "--request", "rq_nope", "--models", "claude-haiku-5");
  expect([unknown.status, unknown.stderr.trim()]).toEqual([1, "request rq_nope not found"]);
  dbRows(dir, "update requests set endpoint = 'chat_completions' where conversation_id = ?", "cv_one"); // an OpenAI body is not translated (D1 = A)
  const mismatch = run(dir, "compare", "--request", requestOf(dir, "cv_one"), "--models", "claude-haiku-5,gpt-5-mini");
  expect(mismatch.status).toBe(1);
  expect(mismatch.stderr).toMatch(/^claude-haiku-5: served by an anthropic provider; OpenAI bodies are not translated/);
  writeFileSync(join(dir, "empty.txt"), " \n");
  const empty = run(dir, "compare", "--prompt-file", "empty.txt", "--models", "claude-haiku-5");
  expect([empty.status, empty.stderr.trim()]).toEqual([1, "prompt file empty.txt is empty"]);
  compareConfig(dir, "http://127.0.0.1:9", "$COMMONS_TEST_COMPARE_KEY");
  writeFileSync(join(dir, "p.txt"), "hi");
  const keyless = run(dir, "compare", "--prompt-file", "p.txt", "--models", "claude-haiku-5,gpt-5-mini");
  expect([keyless.status, keyless.stderr.trim()]).toEqual([1, "compare gpt-5-mini: $COMMONS_TEST_COMPARE_KEY is not set"]);
  expect(ownRows(dir)).toBe(0);
});

test("cli: compare --request with an unknown id says not found before checking the models' keys", () => {
  const dir = tmp();
  compareConfig(dir, "http://127.0.0.1:9");
  const yaml = join(dir, "commons.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replace("key: fake-key-value", "key: $COMMONS_TEST_COMPARE_KEY")); // the anthropic key
  seedConversation(dir, "cv_one", QUIET);
  const r = run(dir, "compare", "--request", "rq_nope", "--models", "claude-haiku-5");
  expect([r.status, r.stderr.trim()]).toEqual([1, "request rq_nope not found"]);
});

test("cli: reflect still names memory.reflection_model when its key is unset (keyMissing refactor)", async () => {
  const dir = tmp();
  reflectConfig(dir, "http://127.0.0.1:9", "$COMMONS_TEST_REFLECT_KEY");
  seedConversation(dir, "cv_one", QUIET);
  const r = await runAsync(dir, "reflect", "--now", "cv_one");
  expect([r.status, r.stderr.trim()]).toEqual([1, "memory.reflection_model claude-haiku-5: $COMMONS_TEST_REFLECT_KEY is not set"]);
});

test("commons memory add/delete/restore/move write meta source cli and add writes a save decision source cli", () => {
  const dir = tmp();
  memoryConfig(dir);
  const id = idOf(add(dir, "--title", "deploy window", "--content", "Tuesdays", "--global").stdout);
  expect(run(dir, "memory", "move", id, "--project", "shop").status).toBe(0);
  expect(run(dir, "memory", "delete", id).status).toBe(0);
  expect(run(dir, "memory", "restore", id).status).toBe(0);
  const audit = dbRows<{ action: string; source: string | null }>(dir, "select a.action, m.source from memory_audit a left join memory_audit_meta m on m.audit_id = a.id order by a.rowid");
  expect(audit).toEqual([{ action: "insert", source: "cli" }, { action: "move", source: "cli" }, { action: "remove", source: "cli" }, { action: "restore", source: "cli" }]);
  const decisions = dbRows<Record<string, unknown>>(dir, "select d.source, d.outcome, d.memory_id, r.command from save_decisions d join engine_runs r on r.id = d.run_id");
  expect(decisions).toEqual([{ source: "cli", outcome: "created", memory_id: id, command: "memory add" }]);
});

test("cli: reflect --now: own-call rows (reflection, judge, embedding) carry request_meta.reflection_run_id; the run has its meta row and its decisions the run id", async () => {
  const dir = tmp();
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url!.endsWith("/embeddings")) return res.end(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3, total_tokens: 3 } }));
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5", content: [{ type: "text", text: MEMORY_REPLY }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(
      join(dir, "commons.yaml"),
      `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value, url: "${url}" }\n  emb: { kind: openai, key: fake-key-value, url: "${url}/v1" }\nmodels:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast }\nmemory: { enabled: true, embedding: { provider: emb, model: e } }\n`,
    );
    seedConversation(dir, "cv_cli", new Date().toISOString());
    const db = openDb(join(dir, "commons.db"));
    new MemoryStore(db, (t) => t).insert({ kind: "fact", title: "Deploy host", content: "Deploys run on host beta", project: "shop" }, null); // same title: the judge is asked
    db.close();
    const r = await runAsync(dir, "reflect", "--now", "cv_cli");
    expect(r.status).toBe(0);
    const [run] = dbRows<{ id: string }>(dir, "select id from reflection_runs");
    const own = dbRows<{ purpose: string; reflection_run_id: string | null }>(dir, "select r.purpose, m.reflection_run_id from requests r join request_meta m on m.request_id = r.id where r.origin = 'commons' order by r.seq");
    // memory Stage 1b: the maintenance after the pass re-embeds the seeded row (saved without a vector); that call is maintenance's, not the run's
    const inRun = own.filter((o) => o.reflection_run_id !== null);
    expect(own.filter((o) => o.reflection_run_id === null)).toEqual([{ purpose: "embedding", reflection_run_id: null }]);
    expect(new Set(inRun.map((o) => o.purpose))).toEqual(new Set(["reflection", "embedding", "judge"]));
    for (const o of inRun) expect(o.reflection_run_id).toBe(run!.id);
    expect(dbRows(dir, "select reflection_run_id from reflection_run_meta")).toEqual([{ reflection_run_id: run!.id }]);
    const decisions = dbRows<{ source: string; reflection_run_id: string }>(dir, "select source, reflection_run_id from save_decisions");
    expect(decisions).toEqual([{ source: "reflection", reflection_run_id: run!.id }]);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("cost CLI on a db with two runs at different prices prints each row at its own run's price", () => {
  const dir = tmp();
  configWith(dir); // the catalog of now: claude-sonnet-5 at in 2
  const db = openDb(join(dir, "commons.db"));
  const runRow = db.prepare("insert into engine_runs(id, kind, command, started_at, version, config_hash, price_json) values (?, 'serve', null, ?, '0.1.0', 'h', ?)");
  runRow.run("run_a", "2026-10-01T00:00:00Z", JSON.stringify({ "claude-sonnet-5": { in: 1, out: 0, cache_read: 0, cache_write: 0 } }));
  runRow.run("run_b", "2026-10-10T00:00:00Z", JSON.stringify({ "claude-sonnet-5": { in: 3, out: 0, cache_read: 0, cache_write: 0 } }));
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at, request_count) values ('conv_runs', 'k', 'claude_code', ?, ?, 2)").run("2026-10-01T00:00:00Z", "2026-10-10T00:00:00Z");
  const req = db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, duration_ms) values (?, 'conv_runs', ?, ?, 'messages', 'client', 'claude-sonnet-5', 'claude-sonnet-5', 'anthropic', 1, 1000000, 0, 0, 0, 1)");
  req.run("rq_a", 1, "2026-10-01T00:00:01Z");
  req.run("rq_b", 2, "2026-10-10T00:00:01Z");
  const meta = db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, ?, 1, 'anthropic')");
  meta.run("rq_a", "run_a");
  meta.run("rq_b", "run_b");
  db.close();
  const r = run(dir, "cost", "conv_runs");
  expect(r.status).toBe(0);
  const lines = r.stdout.split("\n");
  expect(lines[1]).toMatch(/^\s*1\s+claude-sonnet-5 .*\$1\.000000$/);
  expect(lines[2]).toMatch(/^\s*2\s+claude-sonnet-5 .*\$3\.000000$/);
  expect(r.stdout).toMatch(/^agent\s+\$4\.000000$/m);
});

test("cli: dashboard prints the link from data_dir/dashboard.token; without one it exits 1 naming serve", () => {
  const dir = tmp();
  const config = configWith(dir);
  expect(run(dir, "dashboard", "--config", config)).toMatchObject({ status: 1, stderr: expect.stringMatching(/start commons serve first/) });
  writeFileSync(join(dir, "dashboard.token"), "tok_abc123\n");
  expect(run(dir, "dashboard", "--config", config)).toMatchObject({ status: 0, stdout: "http://127.0.0.1:0/_commons/?t=tok_abc123\n" });
  expect(run(dir, "dashboard", "extra", "--config", config).status).toBe(2);
});

test("serve answers /health while the first discovery fetch hangs (a provider that accepts and never answers)", async () => {
  const sockets: import("node:net").Socket[] = [];
  const hang = createNetServer((s) => void sockets.push(s)); // reads nothing, answers nothing
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
  const dir = tmp();
  const config = configWith(dir);
  const hangUrl = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/api/v1`;
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace("providers:\n", `providers:\n  openrouter: { kind: openai, key: fake-key-value-2, url: "${hangUrl}", discover: true }\n`) +
      "aliases: {}\n",
  );
  const child = spawn("node", [cli, "serve", "--config", config], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  try {
    const port = await new Promise<string>((resolve, reject) => {
      child.stdout.on("data", (c) => {
        out += c;
        const m = /commons listening on http:\/\/localhost:(\d+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      child.on("exit", (code) => reject(new Error(`exited ${code}`)));
    });
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0)); // the list fetch is in flight
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(await res.json()).toEqual({ ok: true });
    // no cache yet: the provider URL lists nothing but answers
    expect(await (await fetch(`http://127.0.0.1:${port}/p/openrouter/v1/models`)).json()).toEqual({ object: "list", data: [] });
  } finally {
    child.kill();
    for (const s of sockets) s.destroy();
    hang.close();
  }
});

test("cli: eval-retrieval prints the summary and one line per missed case from a --set file with keyword search; exit 1 on a missing set file or no database, 2 on a stray argument", () => {
  const dir = tmp();
  memoryConfig(dir);
  const a = idOf(add(dir, "--title", "deploy window", "--content", "deploys happen on Tuesdays", "--project", "shop").stdout);
  const b = idOf(add(dir, "--title", "editor", "--content", "the team uses tabs", "--global").stdout);
  const set = join(dir, "set.jsonl");
  writeFileSync(set, [JSON.stringify({ query: "tuesdays", project: "shop", expect: [a], avoid: [b] }), JSON.stringify({ query: "tabs", project: null, expect: [a] })].join("\n"));
  const r = run(dir, "eval-retrieval", "--set", set);
  expect(r.status).toBe(0);
  expect(r.stdout.trim().split("\n")).toEqual(["retrieval: 2 cases, recall 0.500, mrr 0.500, avoid 0.000, dup pairs 0", `${set}:2  missed ${a}`]);
  expect(run(dir, "eval-retrieval").stdout).toBe("retrieval: 0 cases, recall 0.000, mrr 0.000, avoid 0.000, dup pairs 0\n"); // no flags, no set
  expect(run(dir, "eval-retrieval", "--set", join(dir, "nope.jsonl")).status).toBe(1);
  expect(run(dir, "eval-retrieval", "extra").status).toBe(2);
  const empty = tmp();
  memoryConfig(empty);
  expect(run(empty, "eval-retrieval")).toMatchObject({ status: 1, stderr: expect.stringMatching(/^no recordings yet/) });
});

test("cli: baseline writes the snapshot file under measure.baselines_dir and prints its path; a bad range is usage", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "baseline", "--range", "2026-10-19..2026-10-20", "--label", "before", "--tz", "UTC");
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  const path = r.stdout.trim();
  expect(path).toBe(join(dir, "docs", "notes", "baselines", `${new Date().toISOString().slice(0, 10)}-before.json`));
  const b = JSON.parse(readFileSync(path, "utf8"));
  expect(b).toMatchObject({ label: "before", range: { from: "2026-10-19", to: "2026-10-20" }, tz: "UTC", counts: { requests: 4, conversations: 2 } });
  expect(run(dir, "baseline", "--range", "2026-10-19..2026-10-20", "--label", "before", "--tz", "UTC")).toMatchObject({ status: 1, stderr: expect.stringContaining("exists") });
  expect(run(dir, "baseline", "--range", "last-week", "--label", "x").status).toBe(2);
});

test("cli: benchmark suggest prints id, score and reasons of the ranked candidates, no prompt text; bad flags are usage; no recordings is a failure", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "benchmark", "suggest", "--range", "2026-10-19..2026-10-20", "--tz", "UTC", "--top", "5");
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  expect(r.stdout.trim().split("\n").every((l) => l === "no candidate in range" || /^\S+  score \d+\.\d\d(  marked)?  \w+ [\d.e-]+(, \w+ [\d.e-]+)*$/.test(l))).toBe(true);
  expect(run(dir, "benchmark").status).toBe(2);
  expect(run(dir, "benchmark", "suggest", "--top", "0").status).toBe(2);
  expect(run(dir, "benchmark", "suggest", "--range", "last-week").status).toBe(2);
  const empty = tmp();
  configWith(empty);
  expect(run(empty, "benchmark", "suggest")).toMatchObject({ status: 1, stderr: expect.stringMatching(/^no recordings yet/) });
});

test("cli: benchmark suggest --review: no model is a message and no call; an unknown model is usage; without --yes only the estimate is printed and nothing is sent", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const range = ["--range", "2026-10-19..2026-10-20", "--tz", "UTC"];
  expect(run(dir, "benchmark", "suggest", "--review", ...range)).toMatchObject({ status: 2, stderr: expect.stringContaining("measure.review_model") });
  expect(run(dir, "benchmark", "suggest", "--review", "--model", "nope", ...range)).toMatchObject({ status: 2, stderr: expect.stringContaining("not a catalog model") });
  expect(run(dir, "benchmark", "suggest", "--yes", ...range).status).toBe(2); // --yes without --review
  const r = run(dir, "benchmark", "suggest", "--review", "--model", "claude-sonnet-5", ...range);
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/^review: \d+ conversations with claude-sonnet-5, estimated cost \$\d+\.\d{4}/);
  expect(r.stdout).not.toContain("reviewed:");
  const db = openDb(join(dir, "commons.db"));
  expect(db.prepare("select count(*) as n from requests where purpose = 'benchmark.review'").get()).toEqual({ n: 0 });
});

test("cli: eval --label benchmark prints the estimate and sends nothing without --yes; an unknown model, a stray flag or a wrong label is usage", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const r = run(dir, "eval", "--label", "benchmark");
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/^benchmark: \d+ cases, \d+ calls.*estimated cost/);
  expect(r.stdout).toContain("nothing was sent");
  const db = openDb(join(dir, "commons.db"));
  expect(db.prepare("select count(*) as n from eval_runs").get()).toEqual({ n: 0 });
  expect(run(dir, "eval", "--label", "benchmark", "--models", "nope").status).toBe(2);
  expect(run(dir, "eval", "--label", "benchmark", "--status", "open").status).toBe(2);
  expect(run(dir, "eval", "--label", "other").status).toBe(2);
  expect(run(dir, "eval", "--status", "open", "--yes").status).toBe(2);
});

test("cli: baseline diff prints one row per metric and exits 0", () => {
  const dir = tmp();
  configWith(dir);
  seed(dir);
  const a = run(dir, "baseline", "--range", "2026-10-19..2026-10-19", "--label", "a", "--tz", "UTC").stdout.trim();
  const b = run(dir, "baseline", "--range", "2026-10-20..2026-10-20", "--label", "b", "--tz", "UTC").stdout.trim();
  const r = run(dir, "baseline", "diff", a, b.split(/[\\/]/).pop()!); // a path, and a bare name found in baselines_dir
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  const lines = r.stdout.trim().split("\n");
  expect(lines[0]).toMatch(/^metric\s+a\s+b\s+change\s+verdict$/);
  expect(lines).toHaveLength(1 + 26);
  expect(lines.find((l) => l.startsWith("agent_spend_usd "))).toMatch(/(better|worse|same|n\/a)$/);
  expect(run(dir, "baseline", "diff", a).status).toBe(2);
});
