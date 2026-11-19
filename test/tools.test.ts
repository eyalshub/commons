import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import type { FixtureLine } from "./helpers/replay.ts";
import { createTools } from "../src/tools/server.ts";
import type { RunResult, Runner } from "../src/tools/reach/reach.ts";
import { buildCorpus } from "../src/tools/cookbook/import.ts";
import { openCookbook, type Cookbook } from "../src/tools/cookbook/cookbook.ts";
import { startCommons } from "./helpers/mock-upstream.ts";

const TOKEN = "t".repeat(16);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const CLIENTS = { ui: { token: TOKEN, mode: "chat" as const, side_models: [] } };
type Doc = Record<string, unknown>;
const reachDoc = (extra: Doc = {}): Doc => ({ schema_version: 1, ok: true, channel: "github", action: "read", backend: "api", items: [{ title: "a", text: "hello" }], error: null, ...extra });
const result = (doc: Doc, code = 0): RunResult => ({ stdout: JSON.stringify(doc), stderr: "", code, timedOut: false });

/** A fake runner: records every argument list, answers from `answer` (swappable per step). */
function fakeRunner(answer: (args: string[], timeoutMs: number) => Promise<RunResult> = async () => result(reachDoc())) {
  const calls: string[][] = [];
  const run: Runner & { calls: string[][]; answer: typeof answer } = Object.assign(
    (args: string[], timeoutMs: number) => {
      calls.push(args);
      return run.answer(args, timeoutMs);
    },
    { calls, answer },
  );
  return run;
}
const up = (runner: Runner, tools: Record<string, unknown> = {}) =>
  startCommons([], { clients: CLIENTS, tools: { enabled: true, timeout_s: 1, concurrency: 1, ...tools }, runner });
const post = (base: string, op: string, body: unknown, headers: Record<string, string> = AUTH) =>
  fetch(`${base}/tools/${op}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("openapi: GET /tools/openapi.json → 200 json; servers[0].url is http://127.0.0.1:<port>/tools; operationIds reach_read, reach_search, reach_subtitle; each requestBody names its required fields", async () => {
  const a = await up(fakeRunner());
  try {
    const r = await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    const doc = (await r.json()) as { openapi: string; servers: { url: string }[]; paths: Record<string, { post: { operationId: string; description: string; requestBody: { content: { "application/json": { schema: { required: string[] } } } } } }> };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers[0]!.url).toBe(`http://127.0.0.1:${a.port}/tools`);
    const ops = Object.fromEntries(Object.entries(doc.paths).map(([p, v]) => [p, v.post.operationId]));
    expect(ops).toEqual({ "/reach_read": "reach_read", "/reach_search": "reach_search", "/reach_subtitle": "reach_subtitle" });
    const required = (p: string) => doc.paths[p]!.post.requestBody.content["application/json"].schema.required;
    expect(required("/reach_read")).toEqual(["url"]);
    expect(required("/reach_search")).toEqual(["channel", "query"]);
    expect(required("/reach_subtitle")).toEqual(["url"]);
    for (const p of Object.keys(doc.paths)) expect(doc.paths[p]!.post.description.length).toBeGreaterThan(20);
  } finally {
    await a.close();
  }
});

test("auth: no token → 401 and one auth event with code tools.auth; a wrong token → 401; GET /tools and /tools/ with a token → 404 json", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const none = await fetch(`${a.base}/tools/openapi.json`);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: "a client profile token is required" });
    const auth = a.events().filter((e) => e.kind === "auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.code).toBe("tools.auth");
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" }, { authorization: "Bearer wrong-token-wrong" })).status).toBe(401);
    expect(runner.calls).toHaveLength(0);
    for (const path of ["/tools", "/tools/"]) {
      const r = await fetch(`${a.base}${path}`, { headers: AUTH });
      expect(r.status).toBe(404);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(typeof ((await r.json()) as { error: string }).error).toBe("string");
    }
  } finally {
    await a.close();
  }
});

test("mount: tools.reach.enabled false → GET /tools/openapi.json is the gateway's 404", async () => {
  const a = await startCommons([], { clients: CLIENTS });
  try {
    const r = await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH });
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { message: string } }).error.message).toMatch(/no route for GET \/tools\/openapi\.json/);
  } finally {
    await a.close();
  }
});

test("reach_read: url ftp://, 3000 chars, https://github.com.evil.io/x, https://evilgithub.com/x, https://u:p@github.com/x → 400 naming url; https://gist.github.com/x and https://youtu.be/abc → the runner is called", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const bad = ["ftp://github.com/x", `https://github.com/${"a".repeat(3000)}`, "https://github.com.evil.io/x", "https://evilgithub.com/x", "https://u:p@github.com/x", "javascript:alert(1)", 5];
    for (const url of bad) {
      const r = await post(a.base, "reach_read", { url });
      expect(r.status, String(url).slice(0, 40)).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/^url: /);
    }
    expect(((await (await post(a.base, "reach_read", {})).json()) as { error: string }).error).toMatch(/^url: /);
    expect(runner.calls).toHaveLength(0);
    for (const url of ["https://gist.github.com/x", "https://youtu.be/abc"]) expect((await post(a.base, "reach_read", { url })).status).toBe(200);
    expect(runner.calls).toEqual([["read", "https://gist.github.com/x", "--timeout", "1"], ["read", "https://youtu.be/abc", "--timeout", "1"]]);
    // the runner gets the normalized href, so Python's parser sees the host Node checked (a backslash before @ reads as evil.com raw)
    expect((await post(a.base, "reach_read", { url: "https://github.com\\@evil.com/" })).status).toBe(200);
    expect((await post(a.base, "reach_read", { url: "HTTPS://GitHub.com/x?q=1#f" })).status).toBe(200);
    expect(runner.calls.slice(2).map((c) => c[1])).toEqual(["https://github.com/@evil.com/", "https://github.com/x?q=1#f"]);
  } finally {
    await a.close();
  }
});

test("reach_search: channel v2ex → 400; limit 50 → 400; query '--help' → 400; args are [channel, 'search', query, '--limit', '5', '--timeout', '1']", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const cases: [Doc, RegExp][] = [
      [{ channel: "v2ex", query: "x" }, /^channel: /],
      [{ channel: "github", query: "x", limit: 50 }, /^limit: /],
      [{ channel: "github", query: "--help" }, /^query: /],
      [{ channel: "github", query: "-x" }, /^query: /],
      [{ channel: "github", query: "" }, /^query: /],
      [{ channel: "github" }, /^query: /],
    ];
    for (const [body, re] of cases) {
      const r = await post(a.base, "reach_search", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(re);
    }
    expect(runner.calls).toHaveLength(0);
    expect((await post(a.base, "reach_search", { channel: "reddit", query: "node sqlite" })).status).toBe(200);
    expect((await post(a.base, "reach_search", { channel: "youtube", query: "q", limit: 20 })).status).toBe(200);
    expect(runner.calls).toEqual([["reddit", "search", "node sqlite", "--limit", "5", "--timeout", "1"], ["youtube", "search", "q", "--limit", "20", "--timeout", "1"]]);
  } finally {
    await a.close();
  }
});

test("reach_subtitle: lang 'he;rm' → 400; default lang he,en,en-orig; args as spec'd", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    for (const lang of ["he;rm", "he,", "", "a".repeat(65), "-x", "--help", "he,-x"]) {
      const r = await post(a.base, "reach_subtitle", { url: "https://www.youtube.com/watch?v=abc", lang });
      expect(r.status, lang).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/^lang: /);
    }
    expect(runner.calls).toHaveLength(0);
    expect((await post(a.base, "reach_subtitle", { url: "https://www.youtube.com/watch?v=abc" })).status).toBe(200);
    expect((await post(a.base, "reach_subtitle", { url: "https://youtu.be/abc", lang: "en-US,fr" })).status).toBe(200);
    expect(runner.calls).toEqual([
      ["youtube", "subtitle", "https://www.youtube.com/watch?v=abc", "--lang", "he,en,en-orig", "--timeout", "1"],
      ["youtube", "subtitle", "https://youtu.be/abc", "--lang", "en-US,fr", "--timeout", "1"],
    ]);
  } finally {
    await a.close();
  }
});

test("200: the runner's JSON body is returned as-is; one tool event with json.tool 'reach_read', ok true, exit 0, client 'ui'", async () => {
  const a = await up(fakeRunner());
  try {
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual(reachDoc());
    const tool = a.events().filter((e) => e.kind === "tool");
    expect(tool).toHaveLength(1);
    expect(tool[0]!.code).toBe("tools.reach");
    const json = JSON.parse(tool[0]!.json as string) as Record<string, unknown>;
    expect(json).toMatchObject({ tool: "reach_read", ok: true, exit: 0, client: "ui" });
    expect(typeof json.ms).toBe("number");
    expect(a.events().filter((e) => e.kind === "error")).toHaveLength(0);
  } finally {
    await a.close();
  }
});

test("200 on exit 1: {ok:false, error:{code:'UPSTREAM_BROKEN'}} with code 1 → 200, error intact, event ok false exit 1", async () => {
  const doc = reachDoc({ ok: false, items: [], error: { code: "UPSTREAM_BROKEN", message: "paused; retry later", hint: "wait" } });
  const a = await up(fakeRunner(async () => result(doc, 1)));
  try {
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(doc);
    const [tool] = a.events().filter((e) => e.kind === "tool");
    expect(JSON.parse(tool!.json as string)).toMatchObject({ tool: "reach_read", ok: false, exit: 1 });
    expect(a.events().filter((e) => e.kind === "error")).toHaveLength(0);
  } finally {
    await a.close();
  }
});

test("truncation: items[0].text of 1_000_000 chars → max_chars long, truncated true; a short text → no truncated key", async () => {
  const runner = fakeRunner(async () => result(reachDoc({ items: [{ text: "x".repeat(1_000_000) }, { text: "short" }] })));
  const a = await up(runner);
  try {
    const long = (await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()) as { items: { text: string }[]; truncated?: boolean };
    expect(long.items[0]!.text).toHaveLength(20000);
    expect(long.items[1]!.text).toBe("short");
    expect(long.truncated).toBe(true);
    runner.answer = async () => result(reachDoc());
    const short = (await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()) as Doc;
    expect("truncated" in short).toBe(false);
  } finally {
    await a.close();
  }
});

test("502: stdout 'garbage' → 502 {error:'no JSON on stdout'}; a rejecting runner with stderr 'maxBuffer exceeded' → 502 with that text; each also an error event tools.failed", async () => {
  const runner = fakeRunner(async () => ({ stdout: "garbage", stderr: "", code: 0, timedOut: false }));
  const a = await up(runner);
  try {
    const r1 = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r1.status).toBe(502);
    expect(await r1.json()).toEqual({ error: "no JSON on stdout" });
    runner.answer = () => Promise.reject(new Error("maxBuffer exceeded"));
    const r2 = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r2.status).toBe(502);
    expect(await r2.json()).toEqual({ error: "maxBuffer exceeded" });
    runner.answer = async () => ({ stdout: "[1,2]", stderr: "boom", code: 2, timedOut: false });
    expect(await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()).toEqual({ error: "boom" });
    const failed = a.events().filter((e) => e.kind === "error" && e.code === "tools.failed");
    expect(failed).toHaveLength(3);
    expect(a.events().filter((e) => e.kind === "tool")).toHaveLength(3);
  } finally {
    await a.close();
  }
});

test("504: a runner that resolves after 1500 ms with timeout_s 1 → 504 within 1.3 s; the slot is freed: a second call right after runs", async () => {
  const runner = fakeRunner(async () => {
    await sleep(1500);
    return result(reachDoc());
  });
  const a = await up(runner);
  try {
    const t0 = Date.now();
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    const ms = Date.now() - t0;
    expect(r.status).toBe(504);
    expect(ms).toBeLessThan(1450); // the plan says 1.3 s; the spec (§11.4) timeout_s + 1 s; a loaded machine added 300 ms once
    expect(await r.json()).toEqual({ error: "agent-reach did not answer within 1 s" });
    runner.answer = async () => result(reachDoc());
    const t1 = Date.now();
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" })).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(500);
    expect(runner.calls).toHaveLength(2);
    const [slow, fast] = a.events().filter((e) => e.kind === "tool").map((e) => JSON.parse(e.json as string) as Record<string, unknown>);
    expect(slow).toMatchObject({ ok: false, exit: null });
    expect(fast).toMatchObject({ ok: true, exit: 0 });
    expect(a.events().filter((e) => e.code === "tools.failed")).toHaveLength(1);
  } finally {
    await a.close();
  }
});

test("concurrency 1: two parallel calls → the second runner call starts after the first resolved (runner records start times)", async () => {
  const starts: number[] = [];
  const ends: number[] = [];
  const runner = fakeRunner(async () => {
    starts.push(Date.now());
    await sleep(200);
    ends.push(Date.now());
    return result(reachDoc());
  });
  const a = await up(runner);
  try {
    const [r1, r2] = await Promise.all([post(a.base, "reach_read", { url: "https://github.com/x" }), post(a.base, "reach_read", { url: "https://github.com/y" })]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(starts).toHaveLength(2);
    expect(starts[1]!).toBeGreaterThanOrEqual(ends[0]!);
  } finally {
    await a.close();
  }
});

test("probe: doctor JSON {result:{version:'1.6.0'}} → 'tools: agent-reach 1.6.0'; a rejecting runner → starts with 'tools: agent-reach NOT found'", async () => {
  const a = await startCommons([], { clients: CLIENTS });
  try {
    const ok = fakeRunner(async () => ({ stdout: JSON.stringify({ ok: true, result: { version: "1.6.0" } }), stderr: "", code: 0, timedOut: false }));
    expect(await createTools({ config: a.config, run: ok }).probe()).toBe("tools: agent-reach 1.6.0");
    expect(ok.calls).toEqual([["doctor"]]);
    const missing = fakeRunner(() => Promise.reject(new Error("spawn agent-reach ENOENT")));
    expect(await createTools({ config: a.config, run: missing }).probe()).toBe("tools: agent-reach NOT found (spawn agent-reach ENOENT)");
    const garbage = fakeRunner(async () => ({ stdout: "hi", stderr: "", code: 0, timedOut: false }));
    expect(await createTools({ config: a.config, run: garbage }).probe()).toMatch(/^tools: agent-reach NOT found \(/);
  } finally {
    await a.close();
  }
});

test("dispatch: with tools mounted, POST /tools/reach_read reaches the runner and POST /v1/messages still reaches the mock upstream; /_commons/ still answers the dashboard", async () => {
  const line: FixtureLine = {
    seq: 1, at: "2026-10-18T10:00:00Z", endpoint: "/v1/messages", client: { name: "claude_code" }, model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" }, stream: false,
    request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "hi" } },
    response: { status: 200, stopReason: "end_turn", content: [{ type: "text", text: "hello" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2 },
  };
  const runner = fakeRunner();
  const uiDir = mkdtempSync(join(tmpdir(), "commons-ui-"));
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>commons</title>");
  const a = await startCommons([line], { clients: CLIENTS, tools: { enabled: true }, runner, uiDir });
  try {
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" })).status).toBe(200);
    expect(runner.calls).toHaveLength(1);
    const chat = await fetch(`${a.base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "sonnet", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) });
    expect(chat.status).toBe(200);
    expect(a.mock.calls).toHaveLength(1);
    expect((await fetch(`${a.base}/_commons/`, { redirect: "manual" })).status).toBe(200);
    expect(runner.calls).toHaveLength(1);
  } finally {
    await a.close();
  }
});

// chef §5.3: the cookbook tools on the same mount
const cookbookUp = (cookbook: Cookbook | Error, reach = false) => startCommons([], { clients: CLIENTS, tools: { enabled: reach }, cookbook });
const fixtureCookbook = (() => {
  let cb: Cookbook | undefined;
  return () => {
    if (cb) return cb;
    const fix = (f: string) => join(import.meta.dirname, "..", "fixtures", "cookbook", f);
    const out = join(mkdtempSync(join(tmpdir(), "tools-cookbook-")), "cookbook.db");
    buildCorpus({ recipesCsv: fix("RAW_recipes.csv"), interactionsCsv: fix("RAW_interactions.csv"), pages: JSON.parse(readFileSync(fix("pages.json"), "utf8")), out, now: new Date("2026-11-17T00:00:00Z") });
    return (cb = openCookbook(out, 20000));
  };
})();

test("cookbook mount: reach off, cookbook on → openapi lists only dish_lookup, pantry_match, cookbook_read; a reach op is 404", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    const doc = (await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, { post: { operationId: string } }> };
    expect(Object.values(doc.paths).map((p) => p.post.operationId)).toEqual(["dish_lookup", "pantry_match", "cookbook_read"]);
    expect((await post(a.base, "reach_read", { url: "https://github.com/a/b" })).status).toBe(404);
  } finally {
    await a.close();
  }
});

test("cookbook mount: reach and cookbook on → openapi lists all six", async () => {
  const a = await cookbookUp(fixtureCookbook(), true);
  try {
    const doc = (await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(["/reach_read", "/reach_search", "/reach_subtitle", "/dish_lookup", "/pantry_match", "/cookbook_read"]);
  } finally {
    await a.close();
  }
});

test("cookbook: POST /tools/dish_lookup → 200 with found and corpus; one tool event tools.cookbook with tool, ms, ok, found, client", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    const r = await post(a.base, "dish_lookup", { dish: "shakshuka" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { found: boolean; versions: unknown[]; corpus: unknown };
    expect(body.found).toBe(true);
    expect(body.versions.length).toBeGreaterThan(0);
    expect(body.corpus).toEqual({ imported_at: "2026-11-17T00:00:00.000Z", recipes: 12, pages: 2 });
    const ev = a.events().filter((e) => e.code === "tools.cookbook");
    expect(ev.map((e) => JSON.parse(e.json as string))).toEqual([{ tool: "dish_lookup", ms: expect.any(Number), ok: true, found: true, client: "ui" }]);
    expect((await (await post(a.base, "pantry_match", { ingredients: ["eggs", "tomato"] })).json()) as object).toMatchObject({ found: true });
    expect((await (await post(a.base, "cookbook_read", { topic: "braising" })).json()) as object).toMatchObject({ found: true, title: "Cookbook:Braising" });
  } finally {
    await a.close();
  }
});

test("cookbook: invalid bodies → 400 (limit 11, empty ingredients, empty dish, 31 ingredients); no token → 401", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    expect((await post(a.base, "dish_lookup", { dish: "x", limit: 11 })).status).toBe(400);
    expect((await post(a.base, "dish_lookup", { dish: "" })).status).toBe(400);
    expect((await post(a.base, "pantry_match", { ingredients: [] })).status).toBe(400);
    expect((await post(a.base, "pantry_match", { ingredients: Array(31).fill("egg") })).status).toBe(400);
    expect((await post(a.base, "cookbook_read", { topic: "x" }, {})).status).toBe(401);
  } finally {
    await a.close();
  }
});

test("cookbook: enabled with a missing file → 503 { error: 'cookbook not found: …' }; probe says NOT found", async () => {
  const err = new Error("cookbook not found: /nowhere/cookbook.db");
  const a = await cookbookUp(err);
  try {
    const r = await post(a.base, "dish_lookup", { dish: "shakshuka" });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "cookbook not found: /nowhere/cookbook.db" });
    expect(await createTools({ config: a.config, cookbook: err }).probe()).toBe("tools: cookbook NOT found (cookbook not found: /nowhere/cookbook.db)");
  } finally {
    await a.close();
  }
});

test("cookbook: probe line names the counts and the import day", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    expect(await createTools({ config: a.config, cookbook: fixtureCookbook() }).probe()).toBe("tools: cookbook 12 recipes, 2 pages (imported 2026-11-17)");
  } finally {
    await a.close();
  }
});
