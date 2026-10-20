import { test, expect, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 }); // each test spawns node, which can take several seconds on a busy Windows box
import { execFileSync, spawn, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfigText } from "../src/config.ts";
import { openDb } from "../src/db.ts";

const cli = join(process.cwd(), "src/cli.ts");
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT }; // no provider keys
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
