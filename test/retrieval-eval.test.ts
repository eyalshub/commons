import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { ContextDeps } from "../src/context.ts";
import { openDb } from "../src/db.ts";
import { retrievalEval } from "../src/eval.ts";
import { DUP_COSINE, cosine } from "../src/memory/search.ts";
import { MemoryStore, type MemoryInput } from "../src/memory/store.ts";

type Fixture = {
  memories: (MemoryInput & { vector: number[] })[];
  cases: { query: string; vector: number[]; project: string | null; expect?: string[]; avoid?: string[] }[];
};
const fixture = JSON.parse(readFileSync("fixtures/retrieval-set.json", "utf8")) as Fixture;
const titled = (project: string, prefix: string) => fixture.memories.filter((m) => m.project === project && m.title.startsWith(prefix));

/** The fixture seeded into a fresh database; titles map to ids, case queries to their vectors. ContextDeps limit 3 (the brief). */
function seed() {
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t);
  const idOf: Record<string, string> = {};
  for (const { vector, ...input } of fixture.memories) idOf[input.title] = store.insert(input, new Float32Array(vector)).id;
  const vectors = new Map(fixture.cases.map((c) => [c.query, new Float32Array(c.vector)]));
  const context: ContextDeps = { db, store, embedOf: async (text) => vectors.get(text) ?? null, limit: 3, budgetBytes: 32768, timeoutMs: 300, today: () => "2026-10-26", log: () => {} };
  return { db, store, idOf, context };
}

/** The --set file: one JSON line per case, titles resolved to ids. */
function setFile(idOf: Record<string, string>): string {
  const path = join(tmpdir(), `retrieval-set-${process.pid}-${Date.now()}.jsonl`);
  const lines = fixture.cases.map((c) => JSON.stringify({ query: c.query, project: c.project, ...(c.expect ? { expect: c.expect.map((t) => idOf[t]) } : {}), ...(c.avoid ? { avoid: c.avoid.map((t) => idOf[t]) } : {}) }));
  writeFileSync(path, lines.join("\n") + "\n\n"); // a blank line is skipped
  return path;
}

test("the fixture is what the brief asks: 8-dimension vectors, three near-identical p-dup rows, the rare word in one row only", () => {
  expect(fixture.memories).toHaveLength(16);
  expect(fixture.cases).toHaveLength(12);
  for (const m of fixture.memories) expect(m.vector).toHaveLength(8);
  const dup = titled("p-dup", "Deploy").map((m) => new Float32Array(m.vector));
  expect(dup).toHaveLength(3);
  for (const a of dup) for (const b of dup) expect(cosine(a, b)).toBeGreaterThanOrEqual(0.95);
  expect(fixture.memories.filter((m) => /quorvex/.test(`${m.title} ${m.content}`))).toHaveLength(1);
  expect(DUP_COSINE).toBe(0.92);
});

// Under the binary keyword term without dedup (before M10 Stage 1 Task 2) this set measured recall 8/11, mrr 0.65, avoid 0, 3 duplicate pairs:
// (b) the three near-identical rows filled the 3 slots, (c) the rare-word row lost to the common-word rows, (d) the common-word row outranked the 0.90 row.
test("retrievalEval on the synthetic set: 12 cases, recall 10/11, mrr 0.783, avoid 0, no duplicate pairs; (b) (c) (d) pass with the rank term and dedup", async () => {
  const { db, store, idOf, context } = seed();
  const path = setFile(idOf);
  const r = await retrievalEval({ db, context }, { setPath: path });
  expect(r.cases).toBe(12);
  expect(r.recall).toBeCloseTo(10 / 11, 6);
  expect(r.mrr).toBeCloseTo((0.5 + 1 / 3 + 1 + 6) / 10, 6); // (b) second, (c) third, (d) first, six basic cases first, "pager schedule" still missed
  expect(r.avoidRate).toBe(0);
  expect(r.dupPairs).toBe(0);
  const line = (n: number) => r.perCase.find((c) => c.source === `${path}:${n}`)!;
  // (b) one of the three near-identical rows is kept, the other two are skipped, so the different relevant row gets a slot (two share a title, so ids come from the store)
  const dupIds = store.visible("p-dup").filter((m) => m.title.startsWith("Deploy")).map((m) => m.id);
  expect(dupIds).toHaveLength(3);
  expect(line(10).got).toHaveLength(2);
  expect(dupIds).toContain(line(10).got[0]);
  expect(line(10).got[1]).toBe(idOf["Rollback steps"]);
  // (c) the rare word is BM25 rank 1 (keyword 1): 0.7 × 0.40 + 0.3 beats the "the" rows at rank 2–4 (0.7 × 0.41 + 0.3 × 0.95 at best)
  expect(line(11).got).toEqual([idOf["Alpha cluster"], idOf["Beta cluster"], idOf["Quorvex host"]]);
  // (d) "the" ranks the common-word row third among the keyword hits (keyword 0.9): 0.7 × 0.50 + 0.27 < 0.7 × 0.90
  expect(line(12).got).toEqual([idOf["Go-live checklist"], idOf["Go-live owner"]]);
  // a keyword hit under the cosine floor is not injected
  expect(line(9).got).toEqual([]);
  // a case without expect or avoid counts only in `cases`
  expect(line(8)).toMatchObject({ expect: [], avoid: [], got: [idOf["Build server"]] });
  expect((db.prepare("select count(*) as n from requests").get() as { n: number }).n).toBe(0); // nothing written
});

test("retrievalEval reads annotation cases the way eval's retrieval does: missed_memory → expect, wrong_memory_injected → avoid; no ref_id or no turn text → left out", async () => {
  const { db, idOf, context } = seed();
  db.prepare("insert into conversations(id, conversation_key, client, project, first_at, last_at) values ('cv_1', 'k', 'claude_code', 'p-basic', '2026-10-26T10:00:00Z', '2026-10-26T10:00:00Z')").run();
  const req = db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, requested_model, served_model, served_provider, stream, duration_ms, delta_json) values (?, 'cv_1', ?, '2026-10-26T10:00:00Z', 'messages', 'm', 'm', 'anthropic', 0, 1, ?)");
  req.run("rq_1", 1, JSON.stringify({ kind: "user_text", text: "which box compiles releases" }));
  req.run("rq_2", 2, JSON.stringify({ kind: "user_text", text: "who carries beeper tonight" }));
  req.run("rq_3", 3, JSON.stringify({ kind: "assistant_text" }));
  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, created_at) values (?, 'request', ?, ?, ?, '2026-10-26T10:00:00Z')");
  ann.run("an_1", "rq_1", "missed_memory", idOf["Build server"]);
  ann.run("an_2", "rq_2", "wrong_memory_injected", idOf["On-call rota"]); // injected: the avoid rate counts it
  ann.run("an_3", "rq_2", "missed_memory", null); // no ref_id: left out
  ann.run("an_4", "rq_3", "missed_memory", idOf["Build server"]); // no turn text: left out
  ann.run("an_5", "rq_1", "bad_answer", null);
  const r = await retrievalEval({ db, context }, {});
  expect(r.perCase.map((c) => c.source)).toEqual(["an_1", "an_2"]);
  expect(r).toMatchObject({ cases: 2, recall: 1, mrr: 1, avoidRate: 1, dupPairs: 0 });
  expect(r.perCase[1]).toEqual({ source: "an_2", expect: [], avoid: [idOf["On-call rota"]], got: [idOf["On-call rota"]] });
});

test("retrievalEval with no cases reports zeros; a set line without a query string throws", async () => {
  const { db, context } = seed();
  expect(await retrievalEval({ db, context }, {})).toEqual({ cases: 0, recall: 0, mrr: 0, avoidRate: 0, dupPairs: 0, perCase: [] });
  const bad = join(tmpdir(), `retrieval-bad-${process.pid}.jsonl`);
  writeFileSync(bad, '{"project": null}\n');
  await expect(retrievalEval({ db, context }, { setPath: bad })).rejects.toThrow(/query/);
});
