import { expect, test, vi } from "vitest";
import { openDb } from "../src/db.ts";
import { COSINE_FLOOR, DUP_COSINE, cosine, searchMemories, type EmbedOf } from "../src/memory/search.ts";
import { MemoryStore, UNASSIGNED, type MemoryInput } from "../src/memory/store.ts";

const unit = (...n: number[]) => {
  const norm = Math.hypot(...n);
  return new Float32Array(n.map((x) => x / norm));
};
// Fixed strings → fixed unit vectors; anything else is unknown to the provider.
const VECTORS: Record<string, Float32Array> = {
  deploy: unit(1, 0, 0),
  lunch: unit(0, 1, 0),
  "deploy lunch": unit(1, 1, 0), // cosine 0.707 with both
  "near deploy": unit(1, 0.5, 0), // cosine 0.894 with deploy, 0.447 with lunch
};
const calls: string[] = [];
const embedOf: EmbedOf = async (text) => {
  calls.push(text);
  return VECTORS[text] ?? null;
};
const fresh = () => new MemoryStore(openDb(":memory:"), (t) => t);
const mem = (title: string, content: string, project: string | null = "p1", extra: Partial<MemoryInput> = {}): MemoryInput => ({ kind: "fact", title, content, project, ...extra });

test("cosine of identical vectors is 1, orthogonal 0", () => {
  expect(cosine(unit(1, 0, 0), unit(1, 0, 0))).toBeCloseTo(1);
  expect(cosine(unit(1, 0, 0), unit(0, 1, 0))).toBeCloseTo(0);
  expect(cosine(new Float32Array([3, 0]), new Float32Array([1, 0]))).toBeCloseTo(1);
  expect(cosine(new Float32Array([0, 0]), new Float32Array([1, 0]))).toBe(0);
  expect(COSINE_FLOOR).toBe(0.35);
});

test("vector search ranks by 0.7*cosine + 0.3*keyword (keyword = BM25 rank term) and drops rows under the floor", async () => {
  const s = fresh();
  const both = s.insert(mem("Deploy", "deploy runs at noon"), VECTORS["deploy lunch"]);
  const vecOnly = s.insert(mem("Release", "release pipeline"), VECTORS.deploy);
  const kwOnly = s.insert(mem("Deploy notes", "deploy memo"), VECTORS.lunch); // keyword hit, cosine 0 → dropped
  const lunch = s.insert(mem("Lunch", "eat at noon"), VECTORS.lunch);
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  expect(hits.map((h) => h.id)).toEqual([both.id, vecOnly.id]);
  expect(hits[0].keyword).toBe(0.95); // bm25 ranks the shorter "deploy memo" row first; `both` is rank 2
  expect(hits[0].score).toBeCloseTo(0.7 * Math.SQRT1_2 + 0.3 * 0.95);
  expect(hits[0].cosine).toBeCloseTo(Math.SQRT1_2);
  expect(hits[1]).toMatchObject({ score: 0.7, cosine: 1, keyword: 0 });
  expect(hits.some((h) => h.id === kwOnly.id)).toBe(false);
  // cosines with (1, .5, 0): both .949 + keyword, vecOnly .894, kwOnly .447 + keyword (rank 1), lunch .447 above the floor with no keyword,
  // but lunch shares kwOnly's vector exactly, so it is a near-duplicate of a kept hit and is skipped
  const near = await searchMemories(s, embedOf, { query: "near deploy", project: "p1" });
  expect(near.map((h) => h.id)).toEqual([both.id, vecOnly.id, kwOnly.id]);
  expect(near[2].score).toBeCloseTo(0.7 * 0.4472 + 0.3, 3);
});

test("rows without embedding still appear through the keyword term", async () => {
  const s = fresh();
  const noVec = s.insert(mem("Deploy", "deploy runs at noon"), null);
  const wrongDim = s.insert(mem("Deploy dim", "deploy memo"), new Float32Array([1, 0]));
  const vec = s.insert(mem("Release", "release pipeline"), VECTORS.deploy);
  s.insert(mem("Lunch", "eat at noon"), null);
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  expect(hits[0].id).toBe(vec.id);
  expect(hits.slice(1).map((h) => h.id).sort()).toEqual([noVec.id, wrongDim.id].sort());
  expect(hits.slice(1).map((h) => [h.cosine, h.keyword, h.score])).toEqual([[null, 1, 0.3], [null, 0.95, 0.3 * 0.95]]); // BM25 ranks 1 and 2
});

test("keyword-only search when embedOf is null: no vector read, FTS order", async () => {
  const s = fresh();
  const strong = s.insert(mem("Deploy deploy", "deploy runs at noon on the deploy host"), VECTORS.lunch);
  const weak = s.insert(mem("Lunch", "eat at noon, then deploy"), VECTORS.deploy);
  s.insert(mem("Other", "nothing here"), VECTORS.deploy);
  calls.length = 0;
  const hits = await searchMemories(s, null, { query: "deploy", project: "p1" });
  expect(calls).toEqual([]);
  expect(hits.map((h) => h.id)).toEqual([strong.id, weak.id]);
  expect(hits.map((h) => [h.keyword, h.score])).toEqual([[1, 0.3], [0.95, 0.3 * 0.95]]); // 0.3 × (1 − (rank − 1) / 20), cosine term 0
  expect(hits.every((h) => h.cosine === null)).toBe(true);
  // embed returned null (unknown text): same keyword-only path
  const fallback = await searchMemories(s, embedOf, { query: "deploy host", project: "p1" });
  expect(calls).toEqual(["deploy host"]);
  expect(fallback.map((h) => h.id)).toEqual([strong.id, weak.id]);
});

test("keyword-only search never scans the visible rows: hits are read by id", async () => {
  const s = fresh();
  const hit = s.insert(mem("Deploy", "deploy at noon"), VECTORS.deploy);
  for (let i = 0; i < 20; i++) s.insert(mem(`Other ${i}`, "nothing here"), VECTORS.lunch);
  const visible = vi.spyOn(s, "visible");
  const get = vi.spyOn(s, "get");
  expect((await searchMemories(s, null, { query: "deploy", project: "p1" })).map((h) => h.id)).toEqual([hit.id]);
  expect((await searchMemories(s, embedOf, { query: "unknown deploy text", project: "p1" })).map((h) => h.id)).toEqual([hit.id]);
  expect(visible).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(2);
  // scores follow the BM25 rank over the top 20 hits, not the position among the returned ones
  for (let i = 0; i < 6; i++) s.insert(mem(`Deploy ${i}`, "deploy too"), null);
  const scores = (await searchMemories(s, null, { query: "deploy", project: "p1", limit: 4 })).map((h) => h.score);
  expect(scores).toEqual([1, 0.95, 0.9, 0.85].map((k) => 0.3 * k));
});

test("a stored vector with NaN is scored through the keyword term only", async () => {
  const s = fresh();
  const bad = s.insert(mem("Deploy", "deploy at noon"), new Float32Array([NaN, 0, 0]));
  const good = s.insert(mem("Release", "release pipeline"), VECTORS.deploy);
  s.insert(mem("Lunch", "eat at noon"), new Float32Array([NaN, 1, 0]));
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  expect(hits.map((h) => [h.id, h.cosine, h.score])).toEqual([
    [good.id, 1, 0.7],
    [bad.id, null, 0.3],
  ]);
});

test("project scope: P sees P + global; other project's rows absent; _unassigned absent; null project sees global only", async () => {
  const s = fresh();
  const p1 = s.insert(mem("Deploy p1", "deploy here", "p1"), VECTORS.deploy);
  const global = s.insert(mem("Deploy global", "deploy everywhere", null), VECTORS["near deploy"]); // not p1's exact vector: that would be a duplicate
  s.insert(mem("Deploy p2", "deploy there", "p2"), VECTORS.deploy);
  s.insert(mem("Deploy stray", "deploy nowhere", UNASSIGNED), VECTORS.deploy);
  expect((await searchMemories(s, embedOf, { query: "deploy", project: "p1" })).map((h) => h.id).sort()).toEqual([p1.id, global.id].sort());
  expect((await searchMemories(s, embedOf, { query: "deploy", project: null })).map((h) => h.id)).toEqual([global.id]);
  expect((await searchMemories(s, null, { query: "deploy", project: null })).map((h) => h.id)).toEqual([global.id]);
  expect((await searchMemories(s, embedOf, { query: "deploy", project: UNASSIGNED })).map((h) => h.id)).toEqual([global.id]);
});

test("scheduled rows are returned (with their state) and superseded rows never", async () => {
  const s = fresh();
  const active = s.insert(mem("Deploy", "deploy at noon"), VECTORS.deploy);
  const sched = s.schedule(active.id, mem("Deploy", "deploy at nine from January", "p1", { valid_from: "2027-01-01" }), VECTORS.deploy, "scheduled"); // the same vector: a scheduled row is never a duplicate of the active row it replaces
  s.supersede(active.id, mem("Deploy", "deploy at ten"), VECTORS.deploy, "conflict");
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  expect(hits.map((h) => [h.id, h.state, h.content]).sort()).toEqual(
    [
      [active.id, "active", "deploy at ten"],
      [sched.id, "scheduled", "deploy at nine from January"],
    ].sort(),
  );
  expect((await searchMemories(s, null, { query: "deploy", project: "p1" })).map((h) => h.state).sort()).toEqual(["active", "scheduled"]);
});

test("limit respected; default 5", async () => {
  const s = fresh();
  // eight vectors on a ring 50° from `deploy`: cosine 0.64 with the query (above the floor), 0.83 with each other (under DUP_COSINE)
  const ring = (i: number) => unit(Math.cos(0.873), Math.sin(0.873) * Math.cos((i * Math.PI) / 4), Math.sin(0.873) * Math.sin((i * Math.PI) / 4));
  for (let i = 0; i < 8; i++) s.insert(mem(`Deploy ${i}`, `deploy step ${i}`), ring(i));
  expect(await searchMemories(s, embedOf, { query: "deploy", project: "p1" })).toHaveLength(5);
  expect(await searchMemories(s, embedOf, { query: "deploy", project: "p1", limit: 2 })).toHaveLength(2);
  expect(await searchMemories(s, null, { query: "deploy", project: "p1" })).toHaveLength(5);
  expect(await searchMemories(s, null, { query: "deploy", project: "p1", limit: 7 })).toHaveLength(7);
});

test("withBelowFloor: injected hits unchanged; up to 8 below-floor rows after them, highest cosine first, marked; keyword-only returns none", async () => {
  const s = fresh();
  const top = s.insert(mem("Deploy", "deploy at noon"), VECTORS.deploy);
  // cosines with deploy: 0.3, 0.2, … -0.6 (all under the 0.35 floor), inserted out of order
  const cosines = [-0.6, 0.3, -0.2, 0.1, 0.2, -0.5, 0, -0.1, -0.4, -0.3];
  const below = new Map(cosines.map((c) => [c, s.insert(mem(`Row ${c}`, "unrelated"), new Float32Array([c, Math.sqrt(1 - c * c), 0]))]));
  const plain = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  const withBelow = await searchMemories(s, embedOf, { query: "deploy", project: "p1", withBelowFloor: true });
  expect(withBelow.slice(0, plain.length)).toEqual(plain);
  expect(plain.map((h) => [h.id, h.keyword, h.belowFloor])).toEqual([[top.id, 1, undefined]]);
  const rest = withBelow.slice(plain.length);
  expect(rest.map((h) => h.id)).toEqual([0.3, 0.2, 0.1, 0, -0.1, -0.2, -0.3, -0.4].map((c) => below.get(c)!.id));
  for (const h of rest) {
    expect(h.belowFloor).toBe(true);
    expect(h.keyword).toBe(0);
    expect(h.score).toBeCloseTo(0.7 * h.cosine!);
  }
  const keywordOnly = await searchMemories(s, null, { query: "deploy", project: "p1", withBelowFloor: true });
  expect(keywordOnly.map((h) => [h.id, h.keyword, h.belowFloor])).toEqual([[top.id, 1, undefined]]);
});

test("searchMemories passes conversationId to embedOf", async () => {
  const seen: (string | undefined)[] = [];
  await searchMemories(fresh(), async (_text, conversationId) => (seen.push(conversationId), null), { query: "deploy", project: "p1", conversationId: "cv_1" });
  expect(seen).toEqual(["cv_1"]);
});

test("keyword term: 1 − (rank − 1) / 20 by BM25 position over the top 20 hits; a hit outside the top 20 gets 0 and, with no cosine, is not a hit", async () => {
  const s = fresh();
  // 21 rows without a vector all match "deploy"; the shorter rows rank first
  const ids = Array.from({ length: 21 }, (_, i) => s.insert(mem(`Deploy ${i}`, "deploy " + "word ".repeat(i)), null).id);
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1", limit: 25 });
  expect(hits).toHaveLength(20);
  expect(hits.map((h) => h.id)).toEqual(ids.slice(0, 20));
  expect(hits.map((h) => h.keyword)).toEqual(Array.from({ length: 20 }, (_, i) => 1 - i / 20));
  expect(hits[0]!.score).toBeCloseTo(0.3);
  expect(hits[19]!.score).toBeCloseTo(0.3 * 0.05);
  // a vector row above the floor with no keyword hit still outranks a keyword-only row: 0.7 × 1 > 0.3
  const vec = s.insert(mem("Release", "release pipeline"), VECTORS.deploy);
  expect((await searchMemories(s, embedOf, { query: "deploy", project: "p1", limit: 2 })).map((h) => h.id)).toEqual([vec.id, ids[0]]);
});

test("dedup: a hit whose embedding is within DUP_COSINE of a kept hit is skipped before the limit applies; rows without an embedding are never skipped", async () => {
  const s = fresh();
  const first = s.insert(mem("Deploy", "deploy at noon"), VECTORS.deploy);
  const twin = s.insert(mem("Deploy copy", "deploy at twelve"), unit(1, 0.05, 0)); // cosine 0.999 with `first`
  const near = s.insert(mem("Deploy soon", "deploy at one"), VECTORS["near deploy"]); // cosine 0.894: kept
  const noVec1 = s.insert(mem("Deploy memo", "deploy notes"), null);
  const noVec2 = s.insert(mem("Deploy memo", "deploy notes"), null); // same text, no vector: never a duplicate
  const hits = await searchMemories(s, embedOf, { query: "deploy", project: "p1" });
  expect(hits.slice(0, 2).map((h) => h.id)).toEqual([first.id, near.id]);
  expect(hits.slice(2).map((h) => h.id).sort()).toEqual([noVec1.id, noVec2.id].sort()); // same text: bm25 ties, ordered by id
  expect(hits.some((h) => h.id === twin.id)).toBe(false);
  // the limit counts kept rows: the skipped twin does not use a slot
  expect((await searchMemories(s, embedOf, { query: "deploy", project: "p1", limit: 2 })).map((h) => h.id)).toEqual([first.id, near.id]);
  // the keyword-only path dedups the same way on the stored vectors
  expect((await searchMemories(s, null, { query: "deploy", project: "p1" })).map((h) => h.id).sort()).toEqual([first.id, near.id, noVec1.id, noVec2.id].sort());
  // below-floor rows are listed as before, duplicates or not (`near` has cosine 0.447 with lunch: a hit, not below the floor)
  const below = await searchMemories(s, embedOf, { query: "lunch", project: "p1", withBelowFloor: true });
  expect(below.filter((h) => !h.belowFloor).map((h) => h.id)).toEqual([near.id]);
  expect(below.filter((h) => h.belowFloor).map((h) => h.id).sort()).toEqual([first.id, twin.id].sort());
  expect(DUP_COSINE).toBe(0.92);
});
