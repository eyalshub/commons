import { describe, test, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { COMMONS_CONVERSATION, type Completion } from "../src/llm.ts";
import { redactSecrets } from "../src/redact.ts";
import { PARK_AFTER, reflectConversation, type ReflectDeps } from "../src/memory/reflect.ts";
import type { SaveDeps } from "../src/memory/save.ts";
import { MemoryStore, type MemoryInput } from "../src/memory/store.ts";
import type { EventInput } from "../src/events.ts";
import { claim, maintain, pickConversation, reflectNow, reflectQuiet, release, startWorker, STALE_CLAIM_MS, type WorkerDeps } from "../src/memory/worker.ts";

const TODAY = "2026-10-21";
const YESTERDAY = "2026-10-20";
const NOW = "2026-10-21T12:00:00.000Z";
const minutesAgo = (m: number) => new Date(Date.parse(NOW) - m * 60_000).toISOString();

type Seed = { lastClient?: string; turns?: number; reflected?: number; lastFailure?: string | null; reflecting?: string | null; commonsAt?: string };

/** A conversation with `turns` completed turns and one client request (at `lastClient`) on the last one; optionally an own call after it. */
function seed(db: DatabaseSync, id: string, s: Seed = {}) {
  const { lastClient = minutesAgo(30), turns = 2, reflected = 0, lastFailure = null, reflecting = null, commonsAt } = s;
  db.prepare("insert into conversations(id, conversation_key, client, project, first_at, last_at, reflected_through, last_failure, reflecting_since) values (?, 'k', 'claude_code', 'shop', ?, ?, ?, ?, ?)").run(
    id, lastClient, lastClient, reflected, lastFailure, reflecting,
  );
  for (let i = 1; i <= turns; i++)
    db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values (?, ?, ?, ?, ?, 'completed')").run(`${id}_t${i}`, id, i, i, `prompt ${i}`);
  const req = db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, duration_ms, turn_id) values (?, ?, ?, ?, 'messages', ?, 'm', 'm', 'anthropic', 0, 1, ?)");
  req.run(`${id}_r1`, id, 1, lastClient, "client", `${id}_t${turns}`);
  if (commonsAt) req.run(`${id}_r2`, id, 2, commonsAt, "commons", null);
}

const silentSave = (log: (l: unknown) => void = () => {}): Omit<SaveDeps, "store"> => ({ embedOf: null, judge: async () => null, today: () => TODAY, log });
const reply = (title: string) => JSON.stringify({ memories: [{ kind: "fact", title, content: `${title} value` }] });

/** WorkerDeps over `db` with a scripted `ask` (a function of the conversation id) and the real saveMemory. */
function worker(db: DatabaseSync, ask: (id: string) => Promise<string> = async (id) => reply(`About ${id}`), now: () => string = () => NOW) {
  const logs: Record<string, unknown>[] = [];
  const log = (l: unknown) => logs.push(l as Record<string, unknown>);
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const reflect: ReflectDeps = {
    db,
    ask: async (id): Promise<Completion> => ({ text: await ask(id), usage: { input: 1, output: 1, cache_read: null, cache_write: null }, model: "m", ms: 1, costUsd: null, servedProvider: "anthropic" }),
    saveDeps: () => ({ store, ...silentSave(log) }),
    model: "m", maxMemories: 5, today: () => TODAY, now,
    mask: (t) => t, failuresDir: join(mkdtempSync(join(tmpdir(), "commons-wk-")), "reflection-failures"), log, withheldTools: [],
  };
  const deps: WorkerDeps = { reflect, save: silentSave(log), quietMinutes: 15, log };
  return { deps, logs, store };
}
const conv = (db: DatabaseSync, id: string) =>
  db.prepare("select reflected_through, reflecting_since, last_failure from conversations where id = ?").get(id) as { reflected_through: number; reflecting_since: string | null; last_failure: string | null };
const input = (title: string, content: string, extra: Partial<MemoryInput> = {}): MemoryInput => ({ kind: "fact", title, content, project: "shop", ...extra });

test("pickConversation: quiet conversation with new turns is picked; one with a client request inside the quiet window is not", () => {
  const db = openDb(":memory:");
  seed(db, "cv_busy", { lastClient: minutesAgo(5) });
  expect(pickConversation(db, NOW, 15)).toBeNull();
  seed(db, "cv_newer", { lastClient: minutesAgo(20) });
  seed(db, "cv_older", { lastClient: minutesAgo(40) });
  expect(pickConversation(db, NOW, 15)).toBe("cv_older"); // oldest quiet time first
  db.prepare("update conversations set reflecting_since = ? where id = 'cv_older'").run(minutesAgo(2)); // freshly claimed elsewhere
  expect(pickConversation(db, NOW, 15)).toBe("cv_newer");
  db.prepare("update conversations set reflecting_since = ? where id = 'cv_older'").run(minutesAgo(11)); // stale claim
  expect(pickConversation(db, NOW, 15)).toBe("cv_older");
});

test("an origin commons row (the reflection call itself) newer than the quiet window does not make the conversation busy", () => {
  const db = openDb(":memory:");
  seed(db, "cv_a", { lastClient: minutesAgo(30), commonsAt: minutesAgo(1) });
  expect(pickConversation(db, NOW, 15)).toBe("cv_a");
});

test("cv_commons, fully reflected, parked (save) conversations are never picked; last_failure parse is picked again when new turns arrive", () => {
  const db = openDb(":memory:");
  seed(db, COMMONS_CONVERSATION, { lastClient: minutesAgo(90) });
  seed(db, "cv_done", { lastClient: minutesAgo(80), turns: 2, reflected: 2 });
  seed(db, "cv_save", { lastClient: minutesAgo(70), lastFailure: "save" });
  seed(db, "cv_parse", { lastClient: minutesAgo(50), turns: 2, reflected: 2, lastFailure: "parse" });
  expect(pickConversation(db, NOW, 15)).toBeNull();
  db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values ('cv_parse_t3', 'cv_parse', 3, 3, 'more', 'completed')").run();
  expect(pickConversation(db, NOW, 15)).toBe("cv_parse");
});

const runRow = (db: DatabaseSync, id: string, at: string, failure: string | null) =>
  db.prepare("insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, failure, model, ms) values (?, ?, ?, 1, 2, 2, 0, 0, 0, 0, 0, 1, ?, 'm', 1)").run(`ref_${id}_${at}`, id, at, failure);

test("pickConversation backs off a call failure: skipped while its latest run failed with call inside the quiet window, picked after it or after another run", () => {
  const db = openDb(":memory:");
  seed(db, "cv_a", { lastClient: minutesAgo(60) });
  runRow(db, "cv_a", minutesAgo(5), "call");
  expect(pickConversation(db, NOW, 15)).toBeNull();
  expect(pickConversation(db, new Date(Date.parse(NOW) + 11 * 60_000).toISOString(), 15)).toBe("cv_a"); // 16 minutes after the failure
  runRow(db, "cv_a", minutesAgo(4), "save"); // the latest run is not a call failure
  expect(pickConversation(db, NOW, 15)).toBe("cv_a");
  expect(pickConversation(db, NOW, 15, ["cv_a"])).toBeNull(); // the skip list
});

test("a call failure never parks: PARK_AFTER call failures leave last_failure null", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a");
  const w = worker(db, async () => {
    throw Object.assign(new Error("no answer"), { owner: "provider", retry: "backoff" });
  });
  for (let i = 0; i < PARK_AFTER + 1; i++) expect(await reflectConversation(w.deps.reflect, "cv_a")).toMatchObject({ failure: "call" });
  expect(conv(db, "cv_a")).toEqual({ reflected_through: 0, reflecting_since: null, last_failure: null });
});

test("reflectQuiet: every quiet conversation once, each released after its pass; a failed save is not picked again in the run; a claimed one is skipped", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a", { lastClient: minutesAgo(40) });
  seed(db, "cv_b", { lastClient: minutesAgo(30) });
  seed(db, "cv_c", { lastClient: minutesAgo(50), reflecting: minutesAgo(1) }); // held by another process
  db.exec("create trigger lock before insert on memories when new.title = 'About cv_a' begin select raise(abort, 'database is locked'); end");
  const w = worker(db);
  const held: (string | null)[] = [];
  const runs = [];
  for await (const run of reflectQuiet(w.deps)) {
    held.push(conv(db, run.conversation_id).reflecting_since);
    runs.push(run);
  }
  expect(runs.map((r) => [r.conversation_id, r.failure])).toEqual([["cv_a", "save"], ["cv_b", null]]);
  expect(held).toEqual([null, null]); // released before the next one starts
  expect(conv(db, "cv_a")).toEqual({ reflected_through: 0, reflecting_since: null, last_failure: null });
  expect(conv(db, "cv_c")).toEqual({ reflected_through: 0, reflecting_since: minutesAgo(1), last_failure: null });
});

test("claim: two claims → one true; a claim 11 minutes old is retaken; release clears it", () => {
  expect(STALE_CLAIM_MS).toBe(600_000);
  const db = openDb(":memory:");
  seed(db, "cv_a");
  expect([claim(db, "cv_a", NOW), claim(db, "cv_a", NOW)]).toEqual([true, false]);
  expect(conv(db, "cv_a").reflecting_since).toBe(NOW);
  const later = new Date(Date.parse(NOW) + 11 * 60_000).toISOString();
  expect(claim(db, "cv_a", later)).toBe(true);
  expect(conv(db, "cv_a").reflecting_since).toBe(later);
  release(db, "cv_a");
  expect(conv(db, "cv_a").reflecting_since).toBeNull();
  expect(claim(db, "cv_missing", NOW)).toBe(false);
});

test("maintain: linked scheduled row promoted via promoteDue; parentless due row saved through saveMemory and dropped with a promote audit; superseded row 91 days old expired", async () => {
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const parent = store.insert(input("Deploy day", "Tuesdays"), null);
  const linked = store.schedule(parent.id, input("Deploy day", "Thursdays", { valid_from: YESTERDAY }), null, "conflict");
  const loose = store.insert(input("Office", "Moved to Berlin", { valid_from: YESTERDAY, source_conversation_id: "cv_x", confidence: 70 }), null, "scheduled");
  const old = new MemoryStore(db, (t) => t, () => "2026-07-22T00:00:00.000Z");
  const stale = old.insert(input("Editor", "vim"), null);
  old.supersede(stale.id, input("Editor", "helix"), null, "conflict");

  const m = await maintain(db, silentSave(), TODAY, () => {});
  expect(m).toEqual({ promoted: 1, savedFromSchedule: 1, expired: 1, failed: 0, embedded: 0 });
  expect(store.get(parent.id)).toMatchObject({ state: "active", content: "Thursdays" });
  expect(store.get(linked.id)).toBeUndefined();
  expect(store.get(loose.id)).toBeUndefined();
  expect(store.audit(loose.id).find((a) => a.action === "promote")).toMatchObject({ action: "promote", reason: "saved" }); // save-then-drop, not a direct activation
  const office = store.list({ state: "active" }).filter((r) => r.title === "Office");
  expect(office).toHaveLength(1);
  expect(office[0]).toMatchObject({ content: "Moved to Berlin", valid_from: YESTERDAY, source_conversation_id: "cv_x", confidence: 70, recorded_by: null });
  expect(store.list({ state: "superseded" }).map((r) => r.content)).toEqual(["Tuesdays"]); // the promotion's fresh copy stays; the 91-day-old "vim" is gone
});

test("maintain: parentless 'Code freeze: Fridays' due beside an active identical row → one active row, scheduled row gone (Review Focus 4)", async () => {
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const active = store.insert(input("Code freeze", "Fridays"), null);
  const due = store.insert(input("Code freeze", "Fridays", { valid_from: YESTERDAY }), null, "scheduled");
  const decisions: Record<string, unknown>[] = [];
  const m = await maintain(db, silentSave((l) => decisions.push(l as Record<string, unknown>)), TODAY, () => {});
  expect(m).toEqual({ promoted: 0, savedFromSchedule: 1, expired: 0, failed: 0, embedded: 0 });
  expect(decisions[0]).toMatchObject({ outcome: "unchanged", memoryId: active.id });
  expect(store.list({}).filter((r) => r.title === "Code freeze")).toEqual([expect.objectContaining({ id: active.id, state: "active" })]);
  expect(store.audit(due.id).find((a) => a.action === "promote")).toMatchObject({ action: "promote", reason: "saved" });
});

test("maintain: stored masked text is not masked again (TOKEN=abcdef…uvwx survives promotion unchanged)", async () => {
  const masked = "TOKEN=abcdef…uvwx";
  expect(redactSecrets(masked)).not.toBe(masked); // what a second masking would do
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t, () => NOW);
  store.insert(input("CI token", masked, { valid_from: YESTERDAY }), null, "scheduled");
  await maintain(db, silentSave(), TODAY, () => {});
  expect(store.list({ state: "active" })).toEqual([expect.objectContaining({ title: "CI token", content: masked })]);
});

test("maintain: a throwing save on one row → failed 1, the next row still promoted, the failed row still scheduled", async () => {
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const broken = store.insert(input("Broken", "first", { valid_from: "2026-10-19" }), null, "scheduled");
  const fine = store.insert(input("Fine", "second", { valid_from: YESTERDAY }), null, "scheduled");
  db.exec("create trigger lock before insert on memories when new.title = 'Broken' begin select raise(abort, 'database is locked'); end");
  const logs: Record<string, unknown>[] = [];
  const m = await maintain(db, silentSave(), TODAY, (e) => logs.push(e));
  expect(m).toEqual({ promoted: 0, savedFromSchedule: 1, expired: 0, failed: 1, embedded: 0 });
  expect(logs).toEqual([expect.objectContaining({ code: "memory.promote_failed", message: expect.stringContaining("database is locked") })]);
  expect(store.get(broken.id)?.state).toBe("scheduled");
  expect(store.get(fine.id)).toBeUndefined();
  expect(store.list({ state: "active" }).map((r) => r.title)).toEqual(["Fine"]);
});

test("startWorker: maintain runs at start; tick reflects one picked conversation and releases the claim; ticks never overlap; stop waits", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a", { lastClient: minutesAgo(40) });
  seed(db, "cv_b", { lastClient: minutesAgo(30) });
  let active = 0;
  let most = 0;
  let finished = 0;
  const w = worker(db, async (id) => {
    most = Math.max(most, ++active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    finished++;
    return reply(`About ${id}`);
  });
  w.store.insert(input("Due", "now", { valid_from: YESTERDAY }), null, "scheduled");
  const loop = startWorker(w.deps, { pollMs: 1_000_000 });
  await Promise.all([loop.tick(), loop.tick()]);
  expect(w.logs.find((l) => "savedFromSchedule" in l)).toEqual({ promoted: 0, savedFromSchedule: 1, expired: 0, failed: 0, embedded: 0 });
  expect(w.store.list({ state: "active" }).map((r) => r.title)).toContain("Due");
  expect(most).toBe(1);
  expect(w.logs.filter((l) => "from_turn" in l).map((l) => l.conversation_id)).toEqual(["cv_a", "cv_b"]);
  expect([conv(db, "cv_a"), conv(db, "cv_b")]).toEqual([
    { reflected_through: 2, reflecting_since: null, last_failure: null },
    { reflected_through: 2, reflecting_since: null, last_failure: null },
  ]);
  db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values ('cv_a_t3', 'cv_a', 3, 3, 'more', 'completed')").run();
  void loop.tick();
  await loop.stop();
  expect(finished).toBe(3); // stop waited for the running pass
});

test("startWorker: a tick that throws is logged and the next tick runs", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a");
  let clock = 0;
  const w = worker(db, undefined, () => {
    if (clock++ === 0) throw new Error("clock broke");
    return NOW;
  });
  const loop = startWorker(w.deps, { pollMs: 5 });
  try {
    await vi.waitFor(() => expect(w.logs.some((l) => "from_turn" in l)).toBe(true));
  } finally {
    await loop.stop();
  }
  expect(w.logs).toContainEqual(expect.objectContaining({ code: "reflection.tick_failed", message: "clock broke" }));
});

test("startWorker: a log that throws inside the chain's catch does not stop later work", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a");
  let clock = 0;
  const w = worker(db, undefined, () => {
    if (clock++ === 0) throw new Error("clock broke");
    return NOW;
  });
  const log = w.deps.log;
  w.deps.log = (e) => {
    if ((e as { code?: string }).code === "reflection.tick_failed") throw new Error("stderr closed");
    log(e);
  };
  const loop = startWorker(w.deps, { pollMs: 5 });
  try {
    await vi.waitFor(() => expect(w.logs.some((l) => "from_turn" in l)).toBe(true));
  } finally {
    await loop.stop();
  }
});

test("reflectNow: un-parks, ignores quiet, refuses when claimed by someone else, unknown id throws", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_parked", { lastClient: minutesAgo(1), lastFailure: "save" });
  const w = worker(db);
  const run = await reflectNow(w.deps, "cv_parked");
  expect(run).toMatchObject({ conversation_id: "cv_parked", failure: null, saved: 1 });
  expect(conv(db, "cv_parked")).toEqual({ reflected_through: 2, reflecting_since: null, last_failure: null });
  expect(await reflectNow(w.deps, "cv_parked")).toBeNull(); // nothing new
  seed(db, "cv_busy", { reflecting: minutesAgo(1), lastFailure: "save" });
  await expect(reflectNow(w.deps, "cv_busy")).rejects.toThrow("conversation cv_busy is being reflected");
  expect(conv(db, "cv_busy")).toEqual({ reflected_through: 0, reflecting_since: minutesAgo(1), last_failure: "save" }); // untouched
  await expect(reflectNow(w.deps, "cv_none")).rejects.toThrow("conversation cv_none not found");
});

test("reflectNow is a fresh start for the park count: one more failure does not re-park, PARK_AFTER more do", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a");
  db.exec("create trigger lock before insert on memories when new.title = 'About cv_a' begin select raise(abort, 'database is locked'); end");
  const w = worker(db);
  for (let i = 0; i < PARK_AFTER; i++) await reflectConversation(w.deps.reflect, "cv_a");
  expect(conv(db, "cv_a").last_failure).toBe("save");
  expect(await reflectNow(w.deps, "cv_a")).toMatchObject({ failure: "save", from_turn: 1 });
  expect(conv(db, "cv_a").last_failure).toBeNull();
  for (let i = 1; i < PARK_AFTER - 1; i++) await reflectConversation(w.deps.reflect, "cv_a");
  expect(conv(db, "cv_a").last_failure).toBeNull();
  await reflectConversation(w.deps.reflect, "cv_a");
  expect(conv(db, "cv_a").last_failure).toBe("save");
});

test("worker maintenance pass writes a maintenance.done event with the counts", async () => {
  const db = openDb(":memory:");
  const w = worker(db);
  const events: EventInput[] = [];
  w.store.insert(input("Due", "now", { valid_from: YESTERDAY }), null, "scheduled");
  const loop = startWorker({ ...w.deps, event: (e) => events.push(e) }, { pollMs: 1_000_000 });
  await loop.stop();
  expect(events).toEqual([{ kind: "maintenance", code: "maintenance.done", json: { promoted: 0, savedFromSchedule: 1, expired: 0, failed: 0, embedded: 0 } }]);
  expect(w.logs.find((l) => "savedFromSchedule" in l)).toEqual({ promoted: 0, savedFromSchedule: 1, expired: 0, failed: 0, embedded: 0 }); // the stderr line stays
});

test("maintain writes audit source maintenance and the promotion's save decision with source maintenance", async () => {
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const parent = store.insert(input("Editor", "vim"), null);
  store.insert(input("Editor", "helix", { valid_from: YESTERDAY }), null, "scheduled", parent.id);
  store.insert(input("Office", "Berlin", { valid_from: YESTERDAY }), null, "scheduled");
  const decisions: Record<string, unknown>[] = [];
  await maintain(db, { ...silentSave(), onDecision: (d) => decisions.push(d) }, TODAY, () => {});
  expect(decisions).toEqual([expect.objectContaining({ source: "maintenance", outcome: "created" })]);
  const sources = db.prepare("select a.action, m.source from memory_audit a join memory_audit_meta m on m.audit_id = a.id order by a.rowid").all() as { action: string; source: string }[];
  expect(sources.map((r) => `${r.action}/${r.source}`)).toEqual(["superseded/maintenance", "supersede/maintenance", "promote/maintenance", "insert/maintenance", "promote/maintenance"]);
});

// --- M7 Task 8: the SessionEnd hook's request() ------------------------------------------------------

test("request(id) queues a pass that reflects a conversation inside its quiet window; a second request while pending returns false; after the pass a new request returns true", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_a", { lastClient: minutesAgo(1) }); // one minute quiet: the picker leaves it alone for 14 more
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let asked = 0;
  const w = worker(db, async (id) => {
    asked++;
    await gate;
    return reply(`About ${id}`);
  });
  const loop = startWorker(w.deps, { pollMs: 1_000_000 });
  await loop.tick();
  expect(conv(db, "cv_a").reflected_through).toBe(0); // not quiet long enough: nothing picked
  expect(loop.request("cv_a")).toBe(true);
  expect(loop.request("cv_a")).toBe(false); // one pending pass per conversation
  expect(asked).toBe(0); // request only queues; the pass runs on the chain after the caller returns
  open();
  await loop.tick(); // the chain runs the requested pass, then this tick
  expect(asked).toBe(1);
  expect(conv(db, "cv_a")).toEqual({ reflected_through: 2, reflecting_since: null, last_failure: null });
  expect(w.logs.filter((l) => "from_turn" in l).map((l) => l.conversation_id)).toEqual(["cv_a"]);
  expect(loop.request("cv_a")).toBe(true); // the earlier pass is done: a new request queues again
  await loop.stop();
});

test("M10 Stage 1b: the hook's request() reflects the first four chunks of a long conversation (24 of 30 turns); the poll gets the rest once it is quiet, in a second contiguous run", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_long", { lastClient: minutesAgo(1), turns: 30 });
  db.prepare("update turns set prompt_text = prompt_text || ? where conversation_id = 'cv_long'").run(` ${"u".repeat(1980)}`); // about 2,000 characters a turn: six turns a chunk
  const w = worker(db);
  const loop = startWorker(w.deps, { pollMs: 1_000_000 });
  expect(loop.request("cv_long")).toBe(true);
  await loop.tick(); // the requested pass, then a tick that finds nothing quiet
  expect(conv(db, "cv_long")).toEqual({ reflected_through: 24, reflecting_since: null, last_failure: null });
  db.prepare("update requests set at = ? where conversation_id = 'cv_long'").run(minutesAgo(30));
  await loop.tick();
  expect(conv(db, "cv_long").reflected_through).toBe(30);
  expect(w.logs.filter((l) => "from_turn" in l).map((l) => [l.from_turn, l.to_turn, l.turns, l.attempts])).toEqual([[1, 24, 24, 4], [25, 30, 6, 1]]);
  await loop.stop();
});

test("memory.skip_projects: a test project's conversation is never picked, reflected now, or reflected on a hook request; its memories path stays list/show/delete (M10.5 §3.2)", async () => {
  const db = openDb(":memory:");
  seed(db, "cv_smoke", { lastClient: minutesAgo(40) });
  seed(db, "cv_real");
  db.prepare("update conversations set project = 'model-trial' where id = 'cv_smoke'").run();
  expect(pickConversation(db, NOW, 15)).toBe("cv_smoke");
  expect(pickConversation(db, NOW, 15, [], ["model-trial"])).toBe("cv_real");
  const w = worker(db);
  w.deps.skipProjects = ["model-trial"];
  const runs = [];
  for await (const r of reflectQuiet(w.deps)) runs.push(r.conversation_id);
  expect(runs).toEqual(["cv_real"]);
  await expect(reflectNow(w.deps, "cv_smoke")).rejects.toThrow("conversation cv_smoke is in project model-trial, listed in memory.skip_projects: never reflected");
  const handle = startWorker(w.deps, { pollMs: 3_600_000, maintainMs: 3_600_000 });
  expect(handle.request("cv_smoke")).toBe(true);
  await handle.tick();
  await handle.stop();
  expect(db.prepare("select conversation_id from reflection_runs").all()).toEqual([{ conversation_id: "cv_real" }]);
  // what reflection saved is listed by project, names its source, and is deleted like any memory
  const [saved] = w.store.list({ project: "shop" });
  expect(saved).toMatchObject({ title: "About cv_real", source_conversation_id: "cv_real" });
  w.store.remove(saved!.id, "cli", "cli");
  expect(w.store.list({ project: "shop" })).toEqual([]);
});

describe("maintenance re-embeds memories saved without a vector", () => {
  const embedding = (db: DatabaseSync, id: string) => (db.prepare("select embedding from memories where id = ?").get(id) as { embedding: Uint8Array | null }).embedding;
  const embedder = (fail: (text: string) => boolean = () => false) => {
    const seen: string[] = [];
    const embedOf = async (text: string) => {
      seen.push(text);
      if (fail(text)) throw new Error("embedding provider down");
      return new Float32Array([1, 0]);
    };
    return { seen, embedOf };
  };
  test("maintain embeds visible rows with no vector, at most 20 per pass", async () => {
    const db = openDb(":memory:");
    const store = new MemoryStore(db, (t) => t, () => NOW);
    const rows = Array.from({ length: 25 }, (_, i) => store.insert(input(`Fact ${i}`, `value ${i}`, { valid_from: i === 0 ? "2026-12-01" : YESTERDAY }), null, i === 0 ? "scheduled" : "active"));
    const e = embedder();
    const m = await maintain(db, { ...silentSave(), embedOf: e.embedOf }, TODAY, () => {});
    expect(m.embedded).toBe(20);
    expect(rows.filter((r) => embedding(db, r.id) === null)).toHaveLength(5);
    expect((await maintain(db, { ...silentSave(), embedOf: e.embedOf }, TODAY, () => {})).embedded).toBe(5);
    expect(rows.filter((r) => embedding(db, r.id) === null)).toHaveLength(0);
    // after both passes (ids order rows of one created_at, so row 0 may fall in either): a scheduled row is visible too; the text is the save's
    expect(e.seen).toContain("Fact 0\nvalue 0");
    expect(store.audit(rows[0]!.id).at(-1)).toMatchObject({ action: "embed" });
  });
  test("a failed re-embed leaves the row for the next pass", async () => {
    const db = openDb(":memory:");
    const store = new MemoryStore(db, (t) => t, () => NOW);
    const [a, b, c] = ["Alpha", "Beta", "Gamma"].map((t) => store.insert(input(t, `${t} value`), null));
    const m = await maintain(db, { ...silentSave(), embedOf: embedder((t) => t.startsWith("Beta")).embedOf }, TODAY, () => {});
    expect(m.embedded).toBe(2);
    expect([a, b, c].map((r) => embedding(db, r!.id) === null)).toEqual([false, true, false]);
    expect((await maintain(db, { ...silentSave(), embedOf: embedder().embedOf }, TODAY, () => {})).embedded).toBe(1);
    expect(embedding(db, b!.id)).not.toBeNull();
  });
  test("superseded rows are not re-embedded", async () => {
    const db = openDb(":memory:");
    const store = new MemoryStore(db, (t) => t, () => NOW);
    const live = store.insert(input("Editor", "vim"), null);
    const { superseded } = store.supersede(live.id, input("Editor", "helix"), null, "conflict");
    const m = await maintain(db, { ...silentSave(), embedOf: embedder().embedOf }, TODAY, () => {});
    expect(m.embedded).toBe(1);
    expect(embedding(db, live.id)).not.toBeNull();
    expect(embedding(db, superseded.id)).toBeNull();
  });
  test("a row deleted during its re-embed does not stop the pass", async () => {
    const db = openDb(":memory:");
    const store = new MemoryStore(db, (t) => t, () => NOW);
    const [a, b, c] = ["Alpha", "Beta", "Gamma"].map((t) => store.insert(input(t, `${t} value`), null));
    const embedOf = async (text: string) => {
      if (text.startsWith("Beta")) store.remove(b!.id, "deleted while its embedding call ran");
      return new Float32Array([1, 0]);
    };
    const m = await maintain(db, { ...silentSave(), embedOf }, TODAY, () => {});
    expect(m.embedded).toBe(2);
    expect(store.get(b!.id)).toBeUndefined();
    expect([a, c].map((r) => embedding(db, r!.id) === null)).toEqual([false, false]);
  });
});

describe("sensor alerts after maintenance (memory Stage 1c)", () => {
  /** Five client chat requests with no turn and ten embedding calls, five ok, in the hour before NOW: both alerts open. */
  const seedAlerts = (db: DatabaseSync) => {
    const at = new Date(Date.parse(NOW) - 3_600_000).toISOString();
    db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_s', 'cv_s', 'other', ?, ?)").run(at, at);
    const req = db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
      values (?, 'cv_s', ?, ?, ?, ?, ?, 'm', 'm', 'p', 0, 1)`);
    const meta = db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run', ?, 'openai')");
    for (let i = 1; i <= 5; i++) req.run(`req_c${i}`, i, at, "messages", "client", null);
    for (let i = 1; i <= 10; i++) {
      req.run(`req_e${i}`, 10 + i, at, "embeddings", "commons", "embedding");
      meta.run(`req_e${i}`, i <= 5 ? 1 : 0);
    }
  };
  const sensorLines = (logs: Record<string, unknown>[]) => logs.filter((l) => String(l.code).startsWith("sensor."));

  test("the maintenance pass logs and records each open alert", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const db = openDb(":memory:");
      seedAlerts(db);
      const w = worker(db);
      const events: EventInput[] = [];
      const loop = startWorker({ ...w.deps, event: (e) => events.push(e) }, { pollMs: 1e9, maintainMs: 3_600_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sensorLines(w.logs)).toEqual([]); // not at start: once 5 minutes after it
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sensorLines(w.logs)).toEqual([
        { code: "sensor.no_turns", owner: "commons", retry: "never", message: expect.stringContaining("5 client chat requests") },
        { code: "sensor.embed_failing", owner: "commons", retry: "never", message: expect.stringContaining("5 of 10") },
      ]);
      expect(events.filter((e) => e.kind === "sensor")).toEqual([
        { kind: "sensor", code: "sensor.no_turns", message: expect.any(String) },
        { kind: "sensor", code: "sensor.embed_failing", message: expect.any(String) },
      ]);
      await vi.advanceTimersByTimeAsync(3_600_000); // the hourly maintenance pass: after maintain, again
      expect(sensorLines(w.logs)).toHaveLength(4);
      expect(events.filter((e) => e.kind === "sensor")).toHaveLength(4);
      expect(events.at(-1)).toMatchObject({ kind: "sensor" }); // the sensors run after the pass's maintenance.done
      await loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("no alert, no line", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const db = openDb(":memory:");
      const w = worker(db);
      const events: EventInput[] = [];
      const loop = startWorker({ ...w.deps, event: (e) => events.push(e) }, { pollMs: 1e9, maintainMs: 3_600_000 });
      await vi.advanceTimersByTimeAsync(3_601_000);
      expect(sensorLines(w.logs)).toEqual([]);
      expect(events.filter((e) => e.kind === "sensor")).toEqual([]);
      expect(events.filter((e) => e.kind === "maintenance")).toHaveLength(2); // both passes ran
      await loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
