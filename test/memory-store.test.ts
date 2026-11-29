import { expect, test } from "vitest";
import { openDb } from "../src/db.ts";
import { MemoryConflictError, MemoryStore, normalizeText, overlap, UNASSIGNED, wordSet, type MemoryInput } from "../src/memory/store.ts";
import { redactSecrets } from "../src/redact.ts";

let clock = "2026-10-20T10:00:00.000Z";
const fresh = () => new MemoryStore(openDb(":memory:"), (t) => redactSecrets(t), () => clock);
const fact = (title: string, project: string | null = "p1", extra: Partial<MemoryInput> = {}): MemoryInput => ({
  kind: "fact",
  title,
  content: `${title} content`,
  project,
  ...extra,
});
const vec = (...n: number[]) => new Float32Array(n);

test("insert masks title and content and writes an audit row with after_json", () => {
  const s = fresh();
  const row = s.insert({ kind: "procedure", title: "Deploy TOKEN=abcdefghijklmnopqrstuvwx", content: "TOKEN=abcdefghijklmnopqrstuvwx", project: "p1" }, vec(1, 0));
  expect(row.id).toMatch(/^mem_[0-9a-f]{16}$/);
  expect(row.content).toBe("TOKEN=abcdef…uvwx");
  expect(row.title).toBe("Deploy TOKEN=abcdef…uvwx");
  expect(row).toMatchObject({ state: "active", confidence: 55, valid_from: "2026-10-20", superseded_by: null, recorded_by: null, created_at: clock, updated_at: clock });
  expect(s.get(row.id)?.embedding).toEqual(vec(1, 0));
  const audit = s.audit(row.id);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ action: "insert", reason: null, before: null, at: clock });
  expect((audit[0].after as { content: string; embedding: number[] }).content).toBe("TOKEN=abcdef…uvwx");
  expect((audit[0].after as { embedding: number[] }).embedding).toEqual([1, 0]);
});

test("candidates: active rows of the project plus global, not other projects, not _unassigned, not scheduled/superseded", () => {
  const s = fresh();
  const a = s.insert(fact("p1 fact"), null);
  const g = s.insert(fact("global fact", null), null);
  s.insert(fact("p2 fact", "p2"), null);
  s.insert(fact("stray", UNASSIGNED), null);
  s.insert(fact("later", "p1", { valid_from: "2027-01-01" }), null, "scheduled", a.id);
  s.supersede(g.id, fact("global fact v2", null), null, "conflict");
  const ids = s.candidates("p1").map((r) => r.title).sort();
  expect(ids).toEqual(["global fact v2", "p1 fact"]);
  expect(s.candidates(null).map((r) => r.title)).toEqual(["global fact v2"]);
  expect(s.candidates(UNASSIGNED).map((r) => r.title)).toEqual(["global fact v2"]);
});

test("visible: active and scheduled of project plus global", () => {
  const s = fresh();
  const a = s.insert(fact("p1 fact"), null);
  s.insert(fact("global fact", null), null);
  s.insert(fact("p2 fact", "p2"), null);
  s.insert(fact("stray", UNASSIGNED), null);
  s.insert(fact("later", "p1", { valid_from: "2027-01-01" }), null, "scheduled", a.id);
  s.supersede(a.id, fact("p1 fact v2"), null, "conflict");
  expect(s.visible("p1").map((r) => `${r.title}:${r.state}`).sort()).toEqual(["global fact:active", "later:scheduled", "p1 fact v2:active"]);
  expect(s.visible(null).map((r) => r.title)).toEqual(["global fact"]);
  expect(s.list({ project: "p1" }).map((r) => r.state).sort()).toEqual(["active", "scheduled", "superseded"]);
  expect(s.list({ unassigned: true }).map((r) => r.title)).toEqual(["stray"]);
  expect(s.list({ project: null })).toHaveLength(1);
  expect(s.list({})).toHaveLength(6);
  expect(s.list({ state: "superseded" })).toHaveLength(1);
});

test("keyword: FTS5 match on title or content, limited and scoped by project", () => {
  const s = fresh();
  const a = s.insert({ kind: "fact", title: "Staging host", content: "staging runs on host-7", project: "p1" }, null);
  const b = s.insert({ kind: "fact", title: "Lunch", content: "the team eats at noon, staging aside", project: null }, null);
  s.insert({ kind: "fact", title: "Other staging", content: "p2 staging", project: "p2" }, null);
  s.insert({ kind: "fact", title: "Stray staging", content: "x", project: UNASSIGNED }, null);
  const hits = s.keyword("staging host", "p1", 10);
  expect(hits.map((h) => h.id)).toEqual([a.id, b.id]);
  expect(hits[0].rank).toBeLessThan(hits[1].rank);
  expect(s.keyword("staging", "p1", 1)).toHaveLength(1);
  expect(s.keyword("staging", null, 10).map((h) => h.id)).toEqual([b.id]);
  expect(s.keyword('"quoted" AND (odd) -syntax noon', "p1", 10).map((h) => h.id)).toEqual([b.id]);
  expect(s.keyword("", "p1", 10)).toEqual([]);
  expect(s.keyword("nothing-here", "p1", 10)).toEqual([]);
});

test("supersede: old row copied to a superseded row (content, kind, confidence, valid_from, embedding) linked by superseded_by; live id keeps its id and takes the new value, confidence 55, new embedding; two audit rows", () => {
  const s = fresh();
  const old = s.insert({ kind: "contact", title: "Owner", content: "Dana owns the deploy", project: "p1", confidence: 80, valid_from: "2026-01-01" }, vec(1, 0));
  clock = "2026-10-21T10:00:00.000Z";
  const { live, superseded } = s.supersede(old.id, { kind: "fact", title: "Owner", content: "Sam owns the deploy", project: "p1", recorded_by: "cv_x", confidence: 90 }, vec(0, 1), "conflict");
  expect(live.id).toBe(old.id);
  expect(live).toMatchObject({ kind: "fact", content: "Sam owns the deploy", confidence: 55, valid_from: "2026-10-21", state: "active", recorded_by: "cv_x", created_at: old.created_at, updated_at: clock });
  expect(live.embedding).toEqual(vec(0, 1));
  expect(superseded.id).not.toBe(old.id);
  expect(superseded).toMatchObject({ kind: "contact", content: "Dana owns the deploy", confidence: 80, valid_from: "2026-01-01", state: "superseded", superseded_by: old.id, project: "p1" });
  expect(superseded.embedding).toEqual(vec(1, 0));
  expect(s.get(superseded.id)).toEqual(superseded);
  expect(s.audit(old.id).map((a) => a.action)).toEqual(["insert", "supersede"]);
  expect(s.audit(old.id)[1]).toMatchObject({ reason: "conflict", before: { content: "Dana owns the deploy" }, after: { content: "Sam owns the deploy" } });
  expect(s.audit(superseded.id)).toHaveLength(1);
  expect(s.audit(superseded.id)[0]).toMatchObject({ action: "superseded", reason: "conflict", before: null, after: { content: "Dana owns the deploy" } });
  expect(() => s.supersede(superseded.id, fact("x"), null, "r")).toThrow(/not active/);
  clock = "2026-10-20T10:00:00.000Z";
});

test("mask only incoming text: move, restore, promote and a text-less merge leave stored text byte-identical", () => {
  const s = fresh();
  const once = "TOKEN=abcdef…uvwx"; // redactSecrets of the raw value; a second pass would give TOKEN=***
  const row = s.insert({ kind: "fact", title: "Key TOKEN=abcdefghijklmnopqrstuvwx", content: "TOKEN=abcdefghijklmnopqrstuvwx", project: "p1" }, null);
  expect(row.content).toBe(once);
  const { superseded } = s.supersede(row.id, { kind: "fact", title: "Key", content: "KEY=zyxwvutsrqponmlkjihgfedcba", project: "p1" }, null, "conflict");
  expect(s.get(row.id)?.content).toBe("KEY=zyxwvu…dcba");
  s.move(row.id, "p2");
  s.merge(row.id, { confidenceDelta: 5, material: false }, "same");
  const back = s.restore(superseded.id);
  expect(back.content).toBe(once);
  expect(back.title).toBe(`Key ${once}`);
  expect(s.get(superseded.id)?.content).toBe("KEY=zyxwvu…dcba");
  const move = s.audit(row.id).find((a) => a.action === "move")!;
  expect((move.before as { content: string }).content).toBe((move.after as { content: string }).content);
  const active = s.insert(fact("rate", "p1", { content: "rate is 5" }), null);
  s.schedule(active.id, { kind: "fact", title: "rate", content: "SECRET=abcdefghijklmnopqrstuvwx from today", project: "p1", valid_from: "2026-10-20" }, null, "scheduled");
  s.promoteDue("2026-10-20");
  expect(s.get(active.id)?.content).toBe("SECRET=abcdef…uvwx from today");
});

test("schedule: inserts a scheduled row with superseded_by → active id; the active row is untouched", () => {
  const s = fresh();
  const active = s.insert(fact("rate"), null);
  const sched = s.schedule(active.id, fact("rate", "p1", { content: "rate is 7 from January", valid_from: "2027-01-01" }), vec(1), "scheduled");
  expect(sched).toMatchObject({ state: "scheduled", superseded_by: active.id, valid_from: "2027-01-01", content: "rate is 7 from January" });
  expect(s.get(active.id)).toEqual(active);
  expect(s.audit(sched.id)[0]).toMatchObject({ action: "schedule", reason: "scheduled" });
});

test("merge: material change moves updated_at; non-material does not; confidence capped at 100; title follows content when both given", () => {
  const s = fresh();
  const row = s.insert(fact("rate", "p1", { confidence: 98 }), vec(1, 0));
  clock = "2026-10-22T10:00:00.000Z";
  const same = s.merge(row.id, { confidenceDelta: 5, material: false }, "same");
  expect(same).toMatchObject({ confidence: 100, updated_at: row.updated_at, last_reviewed_at: clock, content: row.content });
  const changed = s.merge(row.id, { title: "Rate TOKEN=abcdefghijklmnopqrstuvwx", content: "rate content, now with detail", embedding: vec(0, 1), confidenceDelta: -10, material: true }, "same");
  expect(changed).toMatchObject({ title: "Rate TOKEN=abcdef…uvwx", content: "rate content, now with detail", confidence: 90, updated_at: clock });
  expect(changed.embedding).toEqual(vec(0, 1));
  expect(s.merge(row.id, { embedding: null, confidenceDelta: -200, material: false }, "same")).toMatchObject({ embedding: null, confidence: 0 });
  expect(s.audit(row.id).map((a) => a.action)).toEqual(["insert", "merge", "merge", "merge"]);
  expect(s.audit(row.id)[2].before).toMatchObject({ confidence: 100 });
  clock = "2026-10-20T10:00:00.000Z";
});

test("restore: a superseded row's values go back onto the live row and the live values become the superseded row", () => {
  const s = fresh();
  const live = s.insert({ kind: "fact", title: "Owner", content: "Dana", project: "p1", confidence: 80 }, vec(1, 0));
  const { superseded } = s.supersede(live.id, { kind: "fact", title: "Owner", content: "Sam", project: "p1" }, vec(0, 1), "conflict");
  const merged = s.merge(live.id, { content: "Sam, since Monday", confidenceDelta: 5, material: true }, "same");
  expect(merged.confidence).toBe(60);
  clock = "2026-10-23T10:00:00.000Z";
  const restored = s.restore(superseded.id);
  expect(restored).toMatchObject({ id: live.id, content: "Dana", confidence: 80, state: "active", updated_at: clock });
  expect(restored.embedding).toEqual(vec(1, 0));
  expect(s.get(superseded.id)).toMatchObject({ content: "Sam, since Monday", confidence: 60, state: "superseded", superseded_by: live.id });
  expect(s.get(superseded.id)?.embedding).toEqual(vec(0, 1));
  expect(s.audit(live.id).at(-1)).toMatchObject({ action: "restore", before: { content: "Sam, since Monday" }, after: { content: "Dana" } });
  expect(() => s.restore(live.id)).toThrow(/not superseded/);
  clock = "2026-10-20T10:00:00.000Z";
});

test("remove deletes the chain and audits each with before_json", () => {
  const s = fresh();
  const live = s.insert(fact("Owner"), null);
  const { superseded } = s.supersede(live.id, fact("Owner", "p1", { content: "v2" }), null, "conflict");
  const sched = s.schedule(live.id, fact("Owner", "p1", { content: "v3", valid_from: "2027-01-01" }), null, "scheduled");
  const other = s.insert(fact("Unrelated"), null);
  const ids = s.remove(live.id, "user");
  expect(ids.sort()).toEqual([live.id, superseded.id, sched.id].sort());
  expect(s.list({})).toHaveLength(1);
  expect(s.get(other.id)).toBeDefined();
  for (const id of ids) {
    const a = s.audit(id).at(-1)!;
    expect(a).toMatchObject({ action: "remove", reason: "user", after: null });
    expect((a.before as { id: string }).id).toBe(id);
  }
  expect(s.remove(sched.id, "again")).toEqual([]);
});

test("move to another project and to global", () => {
  const s = fresh();
  const row = s.insert(fact("stray", UNASSIGNED), null);
  s.supersede(row.id, fact("stray", UNASSIGNED, { content: "v2" }), null, "conflict");
  expect(s.move(row.id, "p1")).toMatchObject({ project: "p1" });
  expect(s.list({ project: "p1" })).toHaveLength(2);
  expect(s.move(row.id, null)).toMatchObject({ project: null });
  expect(s.list({ project: null })).toHaveLength(2);
  expect(s.audit(row.id).at(-1)).toMatchObject({ action: "move", before: { project: "p1" }, after: { project: null } });
});

test("promoteDue: a scheduled row dated today or earlier supersedes its active row; later dates untouched", () => {
  const s = fresh();
  const active = s.insert(fact("rate", "p1", { content: "rate is 5" }), vec(1, 0));
  const due = s.schedule(active.id, fact("rate", "p1", { content: "rate is 7", valid_from: "2026-10-20" }), vec(0, 1), "scheduled");
  const later = s.schedule(active.id, fact("rate", "p1", { content: "rate is 9", valid_from: "2026-11-01" }), null, "scheduled");
  const promoted = s.promoteDue("2026-10-20");
  expect(promoted.map((r) => r.id)).toEqual([active.id]);
  expect(s.get(active.id)).toMatchObject({ content: "rate is 7", state: "active", valid_from: "2026-10-20" });
  expect(s.get(active.id)?.embedding).toEqual(vec(0, 1));
  expect(s.get(due.id)).toBeUndefined();
  expect(s.get(later.id)).toMatchObject({ state: "scheduled" });
  expect(s.list({ state: "superseded" }).map((r) => r.content)).toEqual(["rate is 5"]);
  expect(s.audit(due.id).at(-1)).toMatchObject({ action: "promote", after: null });
  expect(s.promoteDue("2026-10-20")).toEqual([]);
});

test("expireSuperseded: superseded rows older than 90 days deleted with audit; active never", () => {
  const s = fresh();
  clock = "2026-01-01T10:00:00.000Z";
  const a = s.insert(fact("a"), null);
  const b = s.insert(fact("b"), null);
  const oldSup = s.supersede(a.id, fact("a", "p1", { content: "a2" }), null, "conflict").superseded;
  clock = "2026-09-01T10:00:00.000Z";
  const newSup = s.supersede(b.id, fact("b", "p1", { content: "b2" }), null, "conflict").superseded;
  expect(s.expireSuperseded("2026-10-20")).toBe(1);
  expect(s.get(oldSup.id)).toBeUndefined();
  expect(s.get(newSup.id)).toBeDefined();
  expect(s.get(a.id)).toBeDefined();
  expect(s.audit(oldSup.id).at(-1)).toMatchObject({ action: "expire", after: null, before: { content: "a content" } });
  expect(s.expireSuperseded("2026-10-20", 30)).toBe(1);
  expect(s.list({})).toHaveLength(2);
  clock = "2026-10-20T10:00:00.000Z";
});

test("normalizeText / wordSet / overlap on punctuation, case and short words", () => {
  expect(normalizeText("  Hello,  WORLD! It's a—test. ")).toBe("hello world it s a test");
  expect(wordSet("The cat, the Cat & a dog")).toEqual(new Set(["the", "cat", "dog"]));
  expect(overlap(new Set(["a", "b", "c"]), new Set(["b", "c", "d"]))).toBeCloseTo(0.5);
  expect(overlap(new Set(), new Set())).toBe(0);
  expect(overlap(new Set(["x"]), new Set())).toBe(0);
});

test("undelete: a removed chain comes back byte-equal, searchable, with a restore audit per row", () => {
  const s = fresh();
  const live = s.insert(fact("Owner"), vec(1, 0.5));
  const { superseded } = s.supersede(live.id, fact("Owner", "p1", { content: "v2" }), vec(0.25, 1), "conflict");
  const sched = s.schedule(live.id, fact("Owner", "p1", { content: "v3", valid_from: "2027-01-01" }), null, "scheduled");
  const other = s.insert(fact("Other"), null);
  const before = [live.id, superseded.id, sched.id].map((id) => s.get(id)!);
  s.remove(other.id, "user"); // same clock: a separate remove must not come back with this one
  s.remove(live.id, "user");
  expect(s.undelete(superseded.id).map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort());
  expect(before.map((r) => s.get(r.id))).toEqual(before);
  expect(s.get(other.id)).toBeUndefined();
  expect(s.keyword("v2", "p1", 5).map((h) => h.id)).toEqual([live.id]);
  expect(s.candidates("p1").map((r) => r.id)).toEqual([live.id]);
  for (const r of before) expect(s.audit(r.id).at(-1)).toMatchObject({ action: "restore", reason: "undelete", before: null, after: { id: r.id } });
  expect(() => s.undelete(live.id)).toThrow(/is not deleted/);
  expect(() => s.undelete("mem_0000000000000000")).toThrow(/mem_0000000000000000 not found/);
});

test("move: refuses a superseded or scheduled row; each chain row that follows gets its own move audit", () => {
  const s = fresh();
  const live = s.insert(fact("Owner"), null);
  const { superseded } = s.supersede(live.id, fact("Owner", "p1", { content: "v2" }), null, "conflict");
  const sched = s.schedule(live.id, fact("Owner", "p1", { content: "v3", valid_from: "2027-01-01" }), null, "scheduled");
  expect(() => s.move(superseded.id, "p2")).toThrow(/is superseded; move the live row, its history follows/);
  expect(() => s.move(sched.id, "p2")).toThrow(/is scheduled; move the live row/);
  s.move(live.id, "p2");
  for (const id of [live.id, superseded.id, sched.id]) {
    expect(s.get(id)).toMatchObject({ project: "p2" });
    expect(s.audit(id).filter((a) => a.action === "move")).toEqual([expect.objectContaining({ before: expect.objectContaining({ project: "p1" }), after: expect.objectContaining({ project: "p2" }) })]);
  }
});

test("undelete refuses a row expired or promoted after its delete was undone, and brings back only rows still deleted", () => {
  const s = fresh();
  // A: delete X, restore X, move X, expire its history, then restore an expired id
  clock = "2026-01-01T10:00:00.000Z";
  const x = s.insert(fact("Owner"), null);
  const { superseded: sup1 } = s.supersede(x.id, fact("Owner", "p1", { content: "v2" }), null, "conflict");
  const { superseded: sup2 } = s.supersede(x.id, fact("Owner", "p1", { content: "v3" }), null, "conflict");
  s.remove(x.id, "user");
  s.undelete(x.id);
  s.move(x.id, "p2");
  clock = "2026-10-20T10:00:00.000Z";
  expect(s.expireSuperseded("2026-10-20")).toBe(2);
  expect(() => s.undelete(sup1.id)).toThrow(new RegExp(`memory ${sup1.id} .*expire, not a delete`));
  expect(s.list({}).map((r) => [r.id, r.project])).toEqual([[x.id, "p2"]]);
  expect(s.get(sup2.id)).toBeUndefined();
  // B: schedule S on Y, delete Y, restore Y, promote S, then restore S
  const y = s.insert(fact("Freeze"), null);
  const sched = s.schedule(y.id, fact("Freeze", "p1", { content: "freeze later", valid_from: "2026-11-01" }), null, "scheduled");
  s.remove(y.id, "user");
  s.undelete(y.id);
  s.promoteDue("2026-11-01");
  expect(() => s.undelete(sched.id)).toThrow(/promote, not a delete/);
  expect(s.get(y.id)).toMatchObject({ state: "active", content: "freeze later" });
  expect(s.list({ state: "scheduled" })).toEqual([]);
  // a chain row restored on its own after the delete stays out of a later undelete of the same delete
  const z = s.insert(fact("Host"), null);
  const { superseded: zs } = s.supersede(z.id, fact("Host", "p1", { content: "beta" }), null, "conflict");
  s.remove(z.id, "user");
  s.undelete(zs.id); // brings back the chain (z and zs)
  s.remove(zs.id, "user"); // a later delete of zs alone
  expect(s.undelete(zs.id).map((r) => r.id)).toEqual([zs.id]);
});

test("promoteDue leaves a parentless scheduled row alone; a linked one still supersedes its parent", () => {
  const s = fresh();
  const active = s.insert(fact("Code freeze", "p1", { content: "Fridays" }), null);
  const linked = s.schedule(active.id, fact("Code freeze", "p1", { content: "Thursdays", valid_from: "2026-10-19" }), null, "conflict");
  const orphan = s.insert(fact("Code freeze", "p1", { content: "Fridays", valid_from: "2026-10-19" }), null, "scheduled", null);
  expect(s.promoteDue("2026-10-20").map((r) => r.id)).toEqual([active.id]);
  expect(s.get(active.id)).toMatchObject({ state: "active", content: "Thursdays" });
  expect(s.get(linked.id)).toBeUndefined();
  expect(s.get(orphan.id)).toMatchObject({ state: "scheduled", superseded_by: null });
  expect(s.audit(orphan.id).map((a) => a.action)).toEqual(["insert"]);
});

test("dueUnlinked: parentless scheduled rows dated today or earlier, in valid_from then id order; future and linked ones absent", () => {
  const s = fresh();
  const active = s.insert(fact("rate"), null);
  s.schedule(active.id, fact("rate", "p1", { content: "rate is 7", valid_from: "2026-10-01" }), null, "conflict");
  const b = s.insert(fact("b", "p1", { valid_from: "2026-10-20" }), null, "scheduled");
  const a = s.insert(fact("a", "p2", { valid_from: "2026-10-05" }), null, "scheduled");
  const c = s.insert(fact("c", null, { valid_from: "2026-10-20" }), null, "scheduled");
  s.insert(fact("future", "p1", { valid_from: "2026-10-21" }), null, "scheduled");
  const sameDay = [b.id, c.id].sort();
  expect(s.dueUnlinked("2026-10-20").map((r) => r.id)).toEqual([a.id, ...sameDay]);
  expect(s.dueUnlinked("2026-10-04")).toEqual([]);
});

test("dropPromoted deletes the scheduled row with a promote audit holding the row; throws on an active row", () => {
  const s = fresh();
  const row = s.insert(fact("new rule", "p1", { valid_from: "2026-10-01" }), null, "scheduled");
  s.dropPromoted(row.id);
  expect(s.get(row.id)).toBeUndefined();
  expect(s.audit(row.id).at(-1)).toMatchObject({ action: "promote", reason: "saved", before: { id: row.id, state: "scheduled", title: "new rule" }, after: null });
  const active = s.insert(fact("live"), null);
  expect(() => s.dropPromoted(active.id)).toThrow(/active, not scheduled/);
  expect(s.get(active.id)).toBeDefined();
});

const metaSources = (s: MemoryStore) =>
  s.db.prepare("select a.action, a.reason, m.source from memory_audit a left join memory_audit_meta m on m.audit_id = a.id order by a.rowid").all() as { action: string; reason: string | null; source: string | null }[];

test("each audit-writing call with a source writes one memory_audit_meta row per audit row; without a source none; reason column unchanged", () => {
  const s = fresh();
  const a = s.insert(fact("a"), null, "active", null, "cli");
  s.supersede(a.id, fact("a", "p1", { content: "a v2" }), null, "conflict", "reflection");
  const sup = s.list({ state: "superseded" })[0]!;
  s.restore(sup.id, "dashboard");
  s.schedule(a.id, fact("a", "p1", { content: "a later", valid_from: "2027-01-01" }), null, "conflict", "reflection");
  s.merge(a.id, { confidenceDelta: 5, material: false }, "same", "reflection");
  s.move(a.id, "p2", "cli");
  s.promoteDue("2027-01-02", "maintenance");
  const b = s.insert(fact("b"), null, "scheduled", null, "reflection");
  s.dropPromoted(b.id, "maintenance");
  const c = s.insert(fact("c"), null);
  s.remove(c.id, "cli", "cli");
  s.undelete(c.id, "dashboard");
  clock = "2027-06-01T10:00:00.000Z";
  expect(s.expireSuperseded("2027-06-01", 90, "maintenance")).toBe(2);
  clock = "2026-10-20T10:00:00.000Z";
  const rows = metaSources(s);
  expect(rows.map((r) => `${r.action}/${r.reason}/${r.source}`)).toEqual([
    "insert/null/cli",
    "superseded/conflict/reflection", "supersede/conflict/reflection",
    "restore/null/dashboard", "restore/null/dashboard",
    "schedule/conflict/reflection",
    "merge/same/reflection",
    "move/null/cli", "move/null/cli", "move/null/cli",
    "superseded/scheduled/maintenance", "supersede/scheduled/maintenance", "promote/null/maintenance",
    "insert/null/reflection", "promote/saved/maintenance",
    "insert/null/null",
    "remove/cli/cli",
    "restore/undelete/dashboard",
    "expire/null/maintenance", "expire/null/maintenance",
  ]);
  expect((s.db.prepare("select count(*) as n from memory_audit_meta").get() as { n: number }).n).toBe(rows.filter((r) => r.source).length);
});

test("correct on an active memory: old value kept as superseded, live row has the new content, audit reason correction, meta source correction", () => {
  const s = fresh();
  const a = s.insert(fact("Deploy host", "p1", { content: "host alpha", confidence: 80, source_conversation_id: "cv_1" }), vec(1, 0));
  const out = s.correct(a.id, { content: "host beta TOKEN=abcdefghijklmnopqrstuvwx" }, vec(0, 1), "2026-10-20");
  if (!("live" in out)) throw new Error("expected a supersede");
  expect(out.live).toMatchObject({ id: a.id, state: "active", title: "Deploy host", content: "host beta TOKEN=abcdef…uvwx", kind: "fact", project: "p1", confidence: 80, source_conversation_id: "cv_1", valid_from: "2026-10-20" });
  expect(out.live.embedding).toEqual(vec(0, 1));
  expect(out.superseded).toMatchObject({ state: "superseded", superseded_by: a.id, content: "host alpha" });
  expect(metaSources(s).slice(1)).toEqual([
    { action: "superseded", reason: "correction", source: "correction" },
    { action: "supersede", reason: "correction", source: "correction" },
  ]);
  const titled = s.correct(a.id, { title: "Deploy server", content: "host gamma" }, null, "2026-10-20", "dashboard");
  expect("live" in titled && titled.live.title).toBe("Deploy server");
  expect(metaSources(s).at(-1)!.source).toBe("dashboard");
});

test("correct with valid_from after today schedules the corrected value under the active row; the active row is untouched (review point 2)", () => {
  const s = fresh();
  const a = s.insert(fact("Deploy host", "p1", { content: "host alpha", confidence: 70 }), null);
  const out = s.correct(a.id, { content: "host beta", valid_from: "2027-01-01" }, null, "2026-10-20");
  if (!("scheduled" in out)) throw new Error("expected a schedule");
  expect(out.scheduled).toMatchObject({ state: "scheduled", superseded_by: a.id, title: "Deploy host", content: "host beta", valid_from: "2027-01-01", confidence: 70, project: "p1" });
  expect(s.get(a.id)).toEqual(a);
  expect(metaSources(s).at(-1)).toEqual({ action: "schedule", reason: "correction", source: "correction" });
});

test("correct on a superseded row throws MemoryConflictError naming the live id; on a scheduled row names its parent (review point 2)", () => {
  const s = fresh();
  const a = s.insert(fact("a"), null);
  const { superseded } = s.supersede(a.id, fact("a", "p1", { content: "v2" }), null, "conflict");
  const later = s.schedule(a.id, fact("a", "p1", { content: "v3", valid_from: "2027-01-01" }), null, "conflict");
  const conflict = (id: string) => {
    try {
      s.correct(id, { content: "x" }, null, "2026-10-20");
    } catch (e) {
      return e;
    }
    throw new Error("expected a throw");
  };
  for (const id of [superseded.id, later.id]) {
    const e = conflict(id);
    expect(e).toBeInstanceOf(MemoryConflictError);
    expect((e as MemoryConflictError).liveId).toBe(a.id);
  }
  expect(() => s.correct("mem_missing", { content: "x" }, null, "2026-10-20")).toThrow(/not found/);
  expect(s.db.prepare("select count(*) as n from memory_audit_meta").get()).toEqual({ n: 0 });
});

test("setEmbedding writes the vector and one audit row", () => {
  const s = fresh();
  const row = s.insert(fact("Deploy"), null);
  clock = "2026-10-21T10:00:00.000Z";
  s.setEmbedding(row.id, vec(0.5, 1));
  const after = s.get(row.id)!;
  expect(after.embedding).toEqual(vec(0.5, 1));
  expect({ ...after, embedding: null }).toEqual({ ...row, embedding: null }); // nothing else changes, updated_at included
  const audit = s.audit(row.id);
  expect(audit.map((a) => a.action)).toEqual(["insert", "embed"]);
  expect(audit[1]).toMatchObject({ reason: null, at: clock });
  expect((audit[1]!.before as { embedding: null }).embedding).toBeNull();
  expect((audit[1]!.after as { embedding: number[] }).embedding).toEqual([0.5, 1]);
});

test("setEmbedding does not overwrite a vector written meanwhile", () => {
  const s = fresh();
  const row = s.insert(fact("Deploy"), null);
  s.merge(row.id, { embedding: vec(1, 0), confidenceDelta: 0, material: false }, "dup"); // e.g. a save merged into the row while maintenance's embedding call ran
  const audits = s.audit(row.id).length;
  expect(s.setEmbedding(row.id, vec(0, 1))).toBe(false);
  expect(s.get(row.id)!.embedding).toEqual(vec(1, 0));
  expect(s.audit(row.id)).toHaveLength(audits); // no `embed` row
  expect(s.setEmbedding("mem_missing", vec(0, 1))).toBe(false); // a deleted row: no throw, no audit
  const fresh2 = s.insert(fact("Other"), null);
  expect(s.setEmbedding(fresh2.id, vec(0, 1))).toBe(true);
});
