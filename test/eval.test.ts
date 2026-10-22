import { test, expect, afterEach, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 }); // the cli test spawns node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.ts";
import { openDb } from "../src/db.ts";
import { exportAnnotations, recordVerdict, runEval, type EvalDeps } from "../src/eval.ts";
import type { ReflectDeps } from "../src/memory/reflect.ts";
import type { Judge } from "../src/memory/save.ts";
import type { MemoryInput } from "../src/memory/store.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;

const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const TODAY = "2026-10-22";
const VECTOR = new Float32Array([1, 0.5, 0.25]); // one direction for every text: every visible memory is a hit
const SEED: MemoryInput[] = [
  { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
  { kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null },
  { kind: "fact", title: "Elsewhere", content: "a memory of another project", project: "other" },
  { kind: "fact", title: "Gone soon", content: "deleted before the eval", project: null },
];

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** The claude-code fixture's first two requests with memory on; eval deps whose reflection call and judge are canned. */
async function setup(judge: Judge) {
  const c = await startCommons(fixture, { memory: { enabled: true, seed: SEED, embedOf: async () => VECTOR } });
  open.push(c);
  const bodies = rebuildRequests(fixture);
  for (let i = 0; i < 2; i++)
    await (await fetch(c.base + fixture[i]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
  const turnA = c.db.prepare("select id, conversation_id from requests where seq = 2").get() as Obj;
  const mem = (title: string) => (c.db.prepare("select id from memories where title = ?").get(title) as Obj).id as string;
  const reflect: ReflectDeps = {
    db: c.db, model: "claude-haiku-4-5", maxMemories: 5, today: () => TODAY, now: () => new Date().toISOString(), mask: (t) => t, failuresDir: c.trajectoriesDir, log: () => {},
    ask: async () => ({ text: '{"memories":[{"kind":"fact","title":"Deploy target","content":"rsync deploys the build"}]}', usage: { input: 1, output: 1, cache_read: null, cache_write: null }, model: "m", ms: 1, costUsd: null, servedProvider: "p" }),
    saveDeps: () => ({ store: c.memories, embedOf: null, judge, today: () => TODAY, log: () => {} }),
  };
  const deps: EvalDeps = {
    db: c.db, runId: c.run.id, reflect,
    context: { db: c.db, store: c.memories, embedOf: async () => VECTOR, limit: 5, timeoutMs: 300, today: () => TODAY, log: () => {} },
    compare: { catalog: new Catalog(c.config), store: c.store, log: () => {} },
  };
  const annotate = (id: string, target_kind: string, target_id: string, label: string, ref_id: string | null = null, note: string | null = null) =>
    c.db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, note, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(id, target_kind, target_id, label, ref_id, note, new Date().toISOString());
  return { c, deps, turnA, mem, annotate };
}

test("eval: missed_memory passes when ref_id is injected; wrong_memory_injected passes when the memory is gone; silent judge → null; compare labels null until a verdict", async () => {
  let ids: Record<string, string> = {};
  // the judge's verdict depends on which existing memory it is shown
  const judge: Judge = async (_, existing) => (existing.id === ids.same ? "same" : existing.id === ids.distinct ? "distinct" : null);
  const { c, deps, turnA, mem, annotate } = await setup(judge);
  const reflected = (title: string) => c.memories.insert({ kind: "fact", title, content: `${title} content`, project: "sync-tools", source_conversation_id: turnA.conversation_id }, VECTOR);
  ids = { same: reflected("Judged same").id, distinct: reflected("Judged distinct").id, silent: reflected("Judged silent").id };
  // the run that saved them: turns 1..1 of turn A's conversation
  c.db.prepare("insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, model, ms) values ('ref_1', ?, ?, 1, 1, 1, 3, 3, 0, 0, 1, 1, 'm', 1)").run(turnA.conversation_id, new Date().toISOString());
  for (const id of Object.values(ids)) c.db.prepare("insert into save_decisions(id, at, run_id, source, reflection_run_id, memory_id, outcome) values (?, ?, ?, 'reflection', 'ref_1', ?, 'created')").run(`sd_${id}`, new Date().toISOString(), c.run.id, id);
  const gone = mem("Gone soon");
  c.memories.remove(gone, "cli", "cli");
  const nothing = c.memories.insert({ kind: "fact", title: "Typed by hand", content: "no reflection run", project: null }, VECTOR);

  annotate("a_missed", "request", turnA.id, "missed_memory", mem("Shell style"));
  annotate("a_missed_no", "request", turnA.id, "missed_memory", mem("Elsewhere")); // another project: never visible
  annotate("a_wrong_gone", "request", turnA.id, "wrong_memory_injected", gone);
  annotate("a_wrong_still", "request", turnA.id, "wrong_memory_injected", mem("Deploy target"));
  annotate("a_same", "memory", ids.same, "memory_wrong");
  annotate("a_distinct", "memory", ids.distinct, "memory_should_not_exist");
  annotate("a_silent", "memory", ids.silent, "memory_wrong");
  annotate("a_nrun", "memory", nothing.id, "memory_wrong");
  annotate("a_bad", "request", turnA.id, "bad_answer");
  annotate("a_good", "request", turnA.id, "good_example");

  const calls = c.mock.calls.length;
  const out = await runEval(deps, { status: "open" }, "cli");
  expect(out).toEqual({ evalRunId: expect.stringMatching(/^ev_/), cases: 10, passed: 3 });
  const res: Record<string, Obj> = Object.fromEntries((c.db.prepare("select annotation_id, passed, detail_json from eval_results where eval_run_id = ?").all(out.evalRunId) as Obj[]).map((r) => [r.annotation_id, { passed: r.passed, detail: JSON.parse(r.detail_json) }]));
  expect(Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.passed]))).toEqual({
    a_missed: 1, a_missed_no: 0, a_wrong_gone: 1, a_wrong_still: 0, a_same: 0, a_distinct: 1, a_silent: null, a_nrun: null, a_bad: null, a_good: null,
  });
  expect(res.a_missed.detail).toMatchObject({ label: "missed_memory", embedder: true, active_memories: expect.any(Number), injected: expect.arrayContaining([mem("Shell style")]) });
  expect(res.a_silent.detail).toMatchObject({ label: "memory_wrong", reflection_run_id: "ref_1", from_turn: 1, to_turn: 1, verdicts: ["silent"], reason: "the judge was silent" });
  expect(res.a_nrun.detail.reason).toMatch(/no reflection run/);
  expect(res.a_good.detail.reason).toMatch(/good_example/);
  expect(res.a_bad.detail).toMatchObject({ label: "bad_answer", models: ["claude-sonnet-4-5"], compare_group: expect.stringMatching(/^cmp_/) });
  expect(c.mock.calls.length).toBe(calls + 1); // the compare only: preview search and the dry run's reflection call are local here
  expect(c.db.prepare("select count(*) as n from memories where title = 'Deploy target'").get()).toEqual({ n: 1 }); // the dry run saved nothing

  // a person's verdict on the pending compare case
  expect(recordVerdict(c.db, out.evalRunId, "a_bad", { passed: 1, note: "better now" })).toMatchObject({ passed: 1, detail: { verdict: 1, note: "better now" } });
  expect(c.db.prepare("select cases, passed, source, run_id from eval_runs").get()).toEqual({ cases: 10, passed: 4, source: "cli", run_id: c.run.id });
  expect(() => recordVerdict(c.db, out.evalRunId, "a_none", { passed: 1 })).toThrow(/not found/);
});

test("export.jsonl lines carry annotation, target, label, ref_id, note, masked delta, context items, request meta, rebuild ids", async () => {
  const { c, turnA, mem, annotate } = await setup(async () => null);
  annotate("a1", "request", turnA.id, "missed_memory", mem("Shell style"), "should have come");
  annotate("a2", "memory", mem("Deploy target"), "memory_wrong");
  const [first, second] = exportAnnotations(c.db, {}).trim().split("\n").map((l) => JSON.parse(l));
  expect(first).toMatchObject({
    annotation: { id: "a1", status: "open" }, target: { kind: "request", id: turnA.id }, label: "missed_memory", ref_id: mem("Shell style"), note: "should have come",
    request: { id: turnA.id, delta: { kind: "user_text", context: { status: "ok" } }, meta: { request_id: turnA.id, provider_kind: "anthropic" } },
    rebuild: { request_id: turnA.id, conversation_id: turnA.conversation_id, seq: 2, endpoint: "messages", served_model: "claude-sonnet-4-5" },
  });
  expect(first.request.context_items.length).toBeGreaterThan(0);
  expect(first.request.context_items[0]).toEqual({ memory_id: expect.any(String), rank: 1, score: expect.any(Number), cosine: expect.any(Number), keyword: expect.any(Number), injected: 1 });
  expect(second).toMatchObject({ target: { kind: "memory", id: mem("Deploy target") }, label: "memory_wrong", request: null, rebuild: null });
  expect(exportAnnotations(c.db, { label: "memory_wrong" }).trim().split("\n")).toHaveLength(1);
});

test("commons eval --status open writes one eval_runs row and one eval_results row per case", () => {
  const dir = mkdtempSync(join(tmpdir(), "commons-eval-"));
  const config = join(dir, "commons.yaml");
  writeFileSync(
    config,
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value, url: "http://127.0.0.1:9" }\nmodels:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast, price: { in: 1, out: 5 } }\ntimezone: UTC\n`,
  );
  const db = openDb(join(dir, "commons.db"));
  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, status, created_at) values (?, ?, ?, ?, null, ?, '2026-10-22T00:00:00Z')");
  ann.run("an1", "request", "rq_x", "good_example", "open");
  ann.run("an2", "request", "rq_x", "missed_memory", "open"); // no such request: n/a, no call
  ann.run("an3", "request", "rq_x", "other", "resolved"); // not selected
  db.close();
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };
  const out = execFileSync("node", [join(process.cwd(), "src/cli.ts"), "eval", "--status", "open", "--config", config], { cwd: dir, env, encoding: "utf8" });
  expect(out).toMatch(/^eval ev_\w+: 2 cases, 0 passed\n/);
  expect(out).toContain("an1  good_example  n/a");
  const after = openDb(join(dir, "commons.db"));
  expect(after.prepare("select source, cases, passed from eval_runs").all()).toEqual([{ source: "cli", cases: 2, passed: 0 }]);
  expect(after.prepare("select annotation_id, passed from eval_results order by annotation_id").all()).toEqual([{ annotation_id: "an1", passed: null }, { annotation_id: "an2", passed: null }]);
  after.close();
  const bad = (() => {
    try {
      execFileSync("node", [join(process.cwd(), "src/cli.ts"), "eval", "--config", config], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return 0;
    } catch (e) {
      return (e as { status: number }).status;
    }
  })();
  expect(bad).toBe(2); // --status or --ids, exactly one
});
