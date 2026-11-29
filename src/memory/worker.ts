import type { DatabaseSync } from "node:sqlite";
import type { EventInput } from "../events.ts";
import { COMMONS_CONVERSATION } from "../llm.ts";
import type { TypedError } from "../record.ts";
import { sensorAlerts } from "../dashboard/sensors.ts";
import { reflectConversation, type ReflectDeps, type ReflectionRun } from "./reflect.ts";
import { saveMemory, type SaveDeps } from "./save.ts";
import { MemoryStore, type MemoryInput } from "./store.ts";

export const STALE_CLAIM_MS = 600_000;

const before = (now: string, ms: number) => new Date(Date.parse(now) - ms).toISOString();
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The conversation to reflect next (spec §10.5 step 1): new turns, quiet since its last client request, not parked, not claimed, not in `skip`; oldest quiet first.
 * A conversation whose latest run failed with `call` waits one quiet period from that run, so an outage costs one call per conversation per period. */
export function pickConversation(db: DatabaseSync, now: string, quietMinutes: number, skip: string[] = [], skipProjects: string[] = []): string | null {
  const quiet = before(now, quietMinutes * 60_000);
  const row = db
    .prepare(
      `select c.id from conversations c
       join (select conversation_id, max(at) as quiet from requests where origin = 'client' group by conversation_id) q on q.conversation_id = c.id
       where c.id != ? and coalesce(c.last_failure, '') != 'save' and c.id not in (select value from json_each(?)) and coalesce(c.project, '') not in (select value from json_each(?))
         and exists (select 1 from turns t where t.conversation_id = c.id and t.idx > c.reflected_through)
         and q.quiet < ? and (c.reflecting_since is null or c.reflecting_since < ?)
         and coalesce((select r.failure = 'call' and r.at >= ? from reflection_runs r where r.conversation_id = c.id order by r.rowid desc limit 1), 0) = 0
       order by q.quiet, c.id limit 1`,
    )
    .get(COMMONS_CONVERSATION, JSON.stringify(skip), JSON.stringify(skipProjects), quiet, before(now, STALE_CLAIM_MS), quiet) as { id: string } | undefined;
  return row?.id ?? null;
}

/** M10.5 §3.2: the project of a conversation in `memory.skip_projects` (test and smoke projects), else null; such a conversation is never reflected. */
export function skippedProject(db: DatabaseSync, conversationId: string, skipProjects: string[] = []): string | null {
  const row = db.prepare("select project from conversations where id = ?").get(conversationId) as { project: string | null } | undefined;
  return row?.project != null && skipProjects.includes(row.project) ? row.project : null;
}

/** One conditional update, so of two claimers (also in two processes) exactly one wins; a claim older than 10 minutes is retaken. */
export function claim(db: DatabaseSync, conversationId: string, now: string): boolean {
  return (
    db.prepare("update conversations set reflecting_since = ? where id = ? and (reflecting_since is null or reflecting_since < ?)").run(now, conversationId, before(now, STALE_CLAIM_MS))
      .changes === 1
  );
}

export function release(db: DatabaseSync, conversationId: string): void {
  db.prepare("update conversations set reflecting_since = null where id = ?").run(conversationId);
}

export type Maintenance = { promoted: number; savedFromSchedule: number; expired: number; failed: number; embedded: number };

/** Re-embeds per maintenance pass (memory Stage 1b); the rest wait for the next hour. */
const EMBED_PER_PASS = 20;

/** Spec §10.6: linked due rows promote directly; parentless ones go through the save (§10.2) and are then dropped; old superseded rows expire. */
export async function maintain(db: DatabaseSync, save: Omit<SaveDeps, "store">, today: string, log: (e: TypedError) => void, event?: (e: EventInput) => void): Promise<Maintenance> {
  const raw = new MemoryStore(db, (t) => t); // stored text is already masked; masking it again degrades it (memory-store.md §3)
  const promoted = raw.promoteDue(today, "maintenance").length;
  let savedFromSchedule = 0;
  let failed = 0;
  for (const row of raw.dueUnlinked(today)) {
    const input: MemoryInput = { kind: row.kind, title: row.title, content: row.content, project: row.project, valid_from: row.valid_from, confidence: row.confidence };
    if (row.recorded_by !== null) input.recorded_by = row.recorded_by;
    if (row.source_conversation_id !== null) input.source_conversation_id = row.source_conversation_id;
    try {
      await saveMemory({ ...save, store: raw, source: "maintenance" }, input);
      raw.dropPromoted(row.id, "maintenance");
      savedFromSchedule++;
    } catch (e) {
      // The row stays scheduled; next hour's retry is an exact repeat of what was saved, so it comes back unchanged.
      log({ code: "memory.promote_failed", owner: "commons", retry: "backoff", message: messageOf(e) });
      event?.({ kind: "maintenance", code: "maintenance.failed", refId: row.id, message: messageOf(e) });
      failed++;
    }
  }
  const expired = raw.expireSuperseded(today, undefined, "maintenance");
  // visible rows saved without a vector (the embedder failed or was off): the save's embedder and text, so a re-embedded row matches a saved one
  let embedded = 0;
  const missing = save.embedOf
    ? (db.prepare("select id, title, content from memories where embedding is null and state in ('active', 'scheduled') order by created_at, id limit ?").all(EMBED_PER_PASS) as { id: string; title: string; content: string }[])
    : [];
  for (const row of missing) {
    const vector = await save.embedOf!(`${row.title}\n${row.content}`).catch(() => null); // a failure leaves the row null for the next pass
    if (vector && raw.setEmbedding(row.id, vector, "maintenance")) embedded++; // false: deleted or given a vector during the call
  }
  return { promoted, savedFromSchedule, expired, failed, embedded };
}

export type WorkerDeps = {
  reflect: ReflectDeps; save: Omit<SaveDeps, "store">; quietMinutes: number; log: (e: TypedError | ReflectionRun | Maintenance) => void;
  skipProjects?: string[]; // M10.5: memory.skip_projects
  event?: (e: EventInput) => void; // maintenance results and failures (M6 Task 2)
};

/** Memory Stage 1c: the first sensor check after start; later ones follow each hourly maintenance pass. */
export const SENSORS_AFTER_START_MS = 300_000;

/** Maintenance at start and every `maintainMs`; one pick-and-reflect every `pollMs`; the sensor alerts 5 minutes after start and after every later maintenance pass. All work runs one piece at a time.
 * `request(id)` (M7 §10, the SessionEnd hook) queues one pass for that conversation on the same chain, quiet or not, claimed and released as a tick's pass is; false while one is already pending for it. */
export function startWorker(deps: WorkerDeps, opts: { pollMs?: number; maintainMs?: number } = {}): { stop: () => Promise<void>; tick: () => Promise<void>; request: (conversationId: string) => boolean } {
  const { pollMs = 60_000, maintainMs = 3_600_000 } = opts;
  const { db } = deps.reflect;
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const timers = new Set<NodeJS.Timeout>();
  const serial = (work: () => Promise<void>) =>
    (running = running.then(work).catch((e) => {
      try {
        deps.log({ code: "reflection.tick_failed", owner: "commons", retry: "unknown", message: messageOf(e) });
      } catch {
        // a throwing log must not reject the chain: every later piece of work would be skipped
      }
    }));
  // memory Stage 1c: per open alert one log line (serve.log) and one events row kind "sensor"
  const sensorsOnce = async () => {
    for (const a of sensorAlerts(db, new Date(deps.reflect.now()))) {
      deps.log({ code: a.code, owner: "commons", retry: "never", message: a.message });
      deps.event?.({ kind: "sensor", code: a.code, message: a.message });
    }
  };
  const maintainOnce = async (sensors = true) => {
    const m = await maintain(db, deps.save, deps.reflect.today(), deps.log, deps.event);
    deps.log(m);
    deps.event?.({ kind: "maintenance", code: "maintenance.done", json: m });
    if (sensors) await sensorsOnce();
  };
  const reflectClaimed = async (id: string) => {
    if (skippedProject(db, id, deps.skipProjects) || !claim(db, id, deps.reflect.now())) return; // the hook's request names any conversation
    try {
      await reflectConversation(deps.reflect, id);
    } finally {
      release(db, id);
    }
  };
  const reflectOnce = async () => {
    const id = pickConversation(db, deps.reflect.now(), deps.quietMinutes, [], deps.skipProjects);
    if (id) await reflectClaimed(id);
  };
  const pending = new Set<string>();
  // Each run schedules the next after it ends, so a slow pass never stacks up behind its own timer.
  const every = (work: () => Promise<void>, ms: number) => {
    const next = () => {
      if (stopped) return;
      const t = setTimeout(() => {
        timers.delete(t);
        void serial(work).then(next);
      }, ms).unref();
      timers.add(t);
    };
    return next;
  };
  void serial(() => maintainOnce(false)).then(every(maintainOnce, maintainMs)); // the start pass: the sensors wait 5 minutes (below)
  const first = setTimeout(() => {
    timers.delete(first);
    if (!stopped) void serial(sensorsOnce);
  }, SENSORS_AFTER_START_MS).unref();
  timers.add(first);
  every(reflectOnce, pollMs)();
  return {
    tick: () => serial(reflectOnce),
    request: (id) => {
      if (pending.has(id)) return false;
      pending.add(id);
      void serial(() => reflectClaimed(id).finally(() => pending.delete(id)));
      return true;
    },
    stop: async () => {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      await running;
    },
  };
}

/** `commons reflect`: every quiet conversation once, each claimed and released around its own pass (no claim goes stale in a long run).
 * A conversation lost to another process's claim is skipped; none is picked twice in a run, or a failed `save` would be retried until it parks. */
export async function* reflectQuiet(deps: WorkerDeps): AsyncGenerator<ReflectionRun> {
  const { db } = deps.reflect;
  const seen: string[] = [];
  for (let id = pickConversation(db, deps.reflect.now(), deps.quietMinutes, seen, deps.skipProjects); id; id = pickConversation(db, deps.reflect.now(), deps.quietMinutes, seen, deps.skipProjects)) {
    seen.push(id);
    if (!claim(db, id, deps.reflect.now())) continue;
    let run: ReflectionRun | null;
    try {
      run = await reflectConversation(deps.reflect, id);
    } finally {
      release(db, id);
    }
    if (run) yield run;
  }
}

/** `commons reflect --now`: ignores quiet, un-parks (a fresh start for the park count, reflect.ts), and refuses a conversation another pass holds. */
export async function reflectNow(deps: WorkerDeps, conversationId: string): Promise<ReflectionRun | null> {
  const { db } = deps.reflect;
  if (!db.prepare("select 1 from conversations where id = ?").get(conversationId)) throw new Error(`conversation ${conversationId} not found`);
  const skipped = skippedProject(db, conversationId, deps.skipProjects);
  if (skipped) throw new Error(`conversation ${conversationId} is in project ${skipped}, listed in memory.skip_projects: never reflected`);
  if (!claim(db, conversationId, deps.reflect.now())) throw new Error(`conversation ${conversationId} is being reflected`);
  try {
    db.prepare("update conversations set last_failure = null where id = ? and last_failure = 'save'").run(conversationId);
    return await reflectConversation(deps.reflect, conversationId);
  } finally {
    release(db, conversationId);
  }
}
