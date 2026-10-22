import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { complete, type OwnCallDeps } from "../llm.ts";
import type { TypedError } from "../record.ts";
import { redactSecrets } from "../redact.ts";
import { judgePrompt, readRelationship, type Relationship } from "./prompts.ts";
import { cosine, type EmbedOf } from "./search.ts";
import { normalizeText, overlap, wordSet, type AuditSource, type MemoryInput, type MemoryRow, type MemoryStore } from "./store.ts";

export type { Relationship } from "./prompts.ts";
/** null = silent (timeout, parse failure, any error). */
export type Judge = (incoming: MemoryInput, existing: MemoryRow, deadline: AbortSignal) => Promise<Relationship | null>;
export type SaveDecision = {
  outcome: "created" | "updated" | "unchanged" | "superseded" | "scheduled";
  memoryId: string;
  relationship: Relationship | "none";
  judge: Relationship | "silent" | "not_asked";
  judgeMs: number;
  candidates: number;
  best?: { id: string; distance: number | null; overlap: number; sameTitle: boolean };
};
/** One save_decisions row (M6 §9.1): a save's outcome, an invalid reflected item, or a failed save. */
export type DecisionRecord = {
  source: AuditSource; reflectionRunId?: string | null; memoryId?: string | null;
  outcome: SaveDecision["outcome"] | "invalid" | "failed"; relationship?: string | null; judge?: string | null; judgeMs?: number | null;
  candidates?: number | null; best?: SaveDecision["best"] | null; errorCode?: string | null;
};
export type SaveDeps = {
  store: MemoryStore; embedOf: EmbedOf; judge: Judge; today: () => string; log: (line: SaveDecision | TypedError) => void; judgeTimeoutMs?: number;
  /** Passed to every store call and to each decision. */
  source?: AuditSource; reflectionRunId?: string; onDecision?: (d: DecisionRecord) => void;
};

/** Never throws: a lost decision must not turn a committed save into a failed one (one stderr line instead). */
export function writeDecision(db: DatabaseSync, runId: string, d: DecisionRecord): void {
  try {
    db.prepare(
      `insert into save_decisions(id, at, run_id, source, reflection_run_id, memory_id, outcome, relationship, judge, judge_ms, candidates, best_json, error_code)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `sd_${randomBytes(8).toString("hex")}`, new Date().toISOString(), runId, d.source, d.reflectionRunId ?? null, d.memoryId ?? null, d.outcome, d.relationship ?? null,
      d.judge ?? null, d.judgeMs ?? null, d.candidates ?? null, d.best ? redactSecrets(JSON.stringify(d.best)) : null, d.errorCode ?? null,
    );
  } catch (e) {
    console.error(JSON.stringify({ code: "decision.write_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) }));
  }
}

const JUDGE_TIMEOUT_MS = 5000;
const SAME_TITLE_LIMIT = 20;
const NEAREST = 8;
const RECENT = 200;
const KEEP = 3;
const ASK_OVERLAP = 0.2;
const ASK_DISTANCE = 0.45;
const SILENT_DISTANCE = 0.12;
const SILENT_TITLE_DISTANCE = 0.3;
// The deadline signal is the judge's clock; this only bounds a call made with an already-long deadline.
const JUDGE_CALL_TIMEOUT_MS = 60_000;

type Candidate = { row: MemoryRow; exact: boolean; sameTitle: boolean; distance: number | null; overlap: number };

const textOf = (r: { title: string; content: string }) => `${r.title}\n${r.content}`;
const byDistance = (a: Candidate, b: Candidate) => (a.distance ?? Infinity) < (b.distance ?? Infinity) ? -1 : (a.distance ?? Infinity) > (b.distance ?? Infinity) ? 1 : 0;

/** Spec §10.3 step 2: same-title rows plus the nearest (or most recent) ones, ranked exact → same title → distance → overlap. */
function rank(rows: MemoryRow[], masked: MemoryInput, vector: Float32Array | null): Candidate[] {
  const text = textOf(masked);
  const nTitle = normalizeText(masked.title);
  const nText = normalizeText(text);
  const words = wordSet(text);
  const scored = rows.map((row): Candidate => {
    const d = vector && row.embedding?.length === vector.length ? 1 - cosine(vector, row.embedding) : NaN;
    return { row, exact: normalizeText(textOf(row)) === nText, sameTitle: normalizeText(row.title) === nTitle, distance: Number.isNaN(d) ? null : d, overlap: overlap(words, wordSet(textOf(row))) };
  });
  const pool = new Set([...scored.filter((c) => c.sameTitle).slice(0, SAME_TITLE_LIMIT), ...(vector ? [...scored].sort(byDistance).slice(0, NEAREST) : scored.slice(0, RECENT))]);
  return [...pool].sort((a, b) => Number(b.exact) - Number(a.exact) || Number(b.sameTitle) - Number(a.sameTitle) || byDistance(a, b) || b.overlap - a.overlap);
}

const askable = (c: Candidate) => c.sameTitle || c.overlap >= ASK_OVERLAP || (c.distance !== null && c.distance < ASK_DISTANCE);
/** Rule 4: a silent judge may say `same`, never `conflict`. */
const silentVerdict = (c: Candidate): Relationship => (c.distance !== null && (c.distance < SILENT_DISTANCE || (c.sameTitle && c.distance < SILENT_TITLE_DISTANCE)) ? "same" : "distinct");

/** Spec §10.3 step 6: a content hash, so the same memory from the same transcript gets the same key. */
export function idempotencyKey(m: { kind: string; title: string; content: string }): string {
  return createHash("sha256").update(`${m.kind}\x1f${m.title}\x1f${m.content}`).digest("hex");
}

/** `save` with one decision per call: the outcome, or `failed` (then the error is rethrown). */
export async function saveMemory(deps: SaveDeps, input: MemoryInput): Promise<SaveDecision> {
  // shortcut: a caller with onDecision and no source is recorded as cli; every M6 caller passes its source
  const decide = (d: Omit<DecisionRecord, "source" | "reflectionRunId">) => deps.onDecision?.({ source: deps.source ?? "cli", reflectionRunId: deps.reflectionRunId ?? null, ...d });
  let decision: SaveDecision;
  try {
    decision = await save(deps, input);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    decide({ outcome: "failed", memoryId: null, errorCode: typeof code === "string" ? code : "save.failed" });
    throw e;
  }
  const { outcome, memoryId, relationship, judge, judgeMs, candidates, best } = decision;
  decide({ outcome, memoryId, relationship, judge, judgeMs, candidates, best: best ?? null, errorCode: null });
  return decision;
}

async function save(deps: SaveDeps, input: MemoryInput): Promise<SaveDecision> {
  const { store, source } = deps;
  // Rule 0: a key already saved from this conversation (a retried reflection pass) writes nothing.
  const scoped = input.idempotency_key !== undefined && input.source_conversation_id !== undefined;
  if (scoped) {
    const seen = store.db.prepare("select memory_id from memory_saves where source_conversation_id = ? and idempotency_key = ?").get(input.source_conversation_id!, input.idempotency_key!) as { memory_id: string } | undefined;
    if (seen) {
      const decision: SaveDecision = { outcome: "unchanged", memoryId: seen.memory_id, relationship: "none", judge: "not_asked", judgeMs: 0, candidates: 0 };
      deps.log(decision);
      return decision;
    }
  }
  const today = deps.today();
  const incoming: MemoryInput = { ...input, valid_from: input.valid_from ?? today };
  // The store masks what it writes; the judge, the embedding and every comparison see the same masked text.
  const masked: MemoryInput = { ...incoming, title: store.mask(incoming.title), content: store.mask(incoming.content) };
  const vector = deps.embedOf ? await deps.embedOf(textOf(masked)).catch(() => null) : null;

  const ranked = rank(store.candidates(incoming.project), masked, vector);
  const top = ranked.slice(0, KEEP);
  const exact = top.find((c) => c.exact);
  const asked = exact ? [] : top.filter(askable);
  let judgeMs = 0;
  let verdicts: (Relationship | null)[] = [];
  if (asked.length) {
    const deadline = AbortSignal.timeout(deps.judgeTimeoutMs ?? JUDGE_TIMEOUT_MS);
    const t0 = Date.now();
    // The deadline is enforced here, so a judge that ignores its signal or throws synchronously is silent, never a hang.
    const ask = (c: Candidate) =>
      new Promise<Relationship | null>((resolve) => {
        deadline.addEventListener("abort", () => resolve(null), { once: true });
        Promise.resolve().then(() => deps.judge(masked, c.row, deadline)).then(resolve, () => resolve(null));
      });
    verdicts = await Promise.all(asked.map(ask));
    judgeMs = Date.now() - t0;
  }
  const silent = asked.length > 0 && verdicts.every((v) => v === null);
  if (silent) verdicts = asked.map(silentVerdict);
  // A deciding row of the incoming project wins over a foreign (global) one that ranks higher: the foreign one is never rewritten (below).
  const decides = (i: number) => verdicts[i] === "same" || verdicts[i] === "conflict";
  const own = asked.findIndex((c, i) => decides(i) && c.row.project === incoming.project);
  const hitAt = own >= 0 ? own : verdicts.findIndex((_, i) => decides(i));
  const hit = hitAt < 0 ? undefined : asked[hitAt]!;
  const verdict = hitAt < 0 ? undefined : verdicts[hitAt]!;

  const best = top[0];
  const base = {
    relationship: exact ? "same" : verdict ?? (asked.length ? "distinct" : "none"),
    judge: exact || !asked.length ? "not_asked" : silent ? "silent" : verdict ?? "distinct",
    judgeMs,
    candidates: ranked.length,
    ...(best ? { best: { id: best.row.id, distance: best.distance, overlap: best.overlap, sameTitle: best.sameTitle } } : {}),
  } satisfies Partial<SaveDecision>;
  const done = (outcome: SaveDecision["outcome"], memoryId: string) => {
    const decision: SaveDecision = { outcome, memoryId, ...base };
    // `or ignore`: another process may have saved the same pair while this one waited on the judge.
    if (scoped)
      store.db.prepare("insert or ignore into memory_saves(source_conversation_id, idempotency_key, memory_id, outcome, at) values (?, ?, ?, ?, ?)").run(input.source_conversation_id!, input.idempotency_key!, memoryId, outcome, new Date().toISOString());
    return decision;
  };

  // The store write and the idempotency pair commit together: a failed pair insert undoes the write, so a retry saves once.
  const decision = store.tx((): SaveDecision => {
    if (exact) return done("unchanged", exact.row.id);
    // A global row (or any row of another scope) is never rewritten by a save from a project: spec §10.1, only a move can change it.
    const foreign = hit !== undefined && hit.row.project !== incoming.project;
    // A global (or other-scope) row is not touched at all, not even its confidence: spec §10.1, only a move changes it.
    if (hit && verdict === "same" && foreign) return done("unchanged", hit.row.id);
    if (hit && verdict === "same") {
      const have = wordSet(hit.row.content);
      const want = wordSet(masked.content);
      const added = [...want].filter((w) => !have.has(w)).length;
      const dropped = [...have].filter((w) => !want.has(w)).length;
      const changed = added > dropped;
      store.merge(hit.row.id, { ...(changed ? { title: incoming.title, content: incoming.content, embedding: vector } : {}), confidenceDelta: 5, material: changed }, "same", source);
      return done(changed ? "updated" : "unchanged", hit.row.id);
    }
    if (hit && verdict === "conflict" && !foreign) {
      if (incoming.valid_from! <= today) return done("superseded", store.supersede(hit.row.id, incoming, vector, "conflict", source).live.id);
      return done("scheduled", store.schedule(hit.row.id, incoming, vector, "conflict", source).id);
    }
    // A new value dated later waits as scheduled (spec §10.2); with no active row to point at, the worker promotes it through a save (dueUnlinked).
    const future = incoming.valid_from! > today;
    return done(future ? "scheduled" : "created", store.insert(incoming, vector, future ? "scheduled" : "active", null, source).id);
  });
  deps.log(decision);
  return decision;
}

/** A user's correction (M6 §9.1): the new text embedded, then `store.correct` with source `correction`; the judge is never asked. */
export async function correctMemory(deps: SaveDeps, id: string, input: { title?: string; content: string; valid_from?: string }): Promise<ReturnType<MemoryStore["correct"]>> {
  const { store } = deps;
  const row = store.get(id);
  // not found or not active: the store's refusal, before any embedding is paid for
  if (row?.state !== "active") return store.correct(id, input, null, deps.today(), "correction");
  const title = input.title === undefined ? row.title : store.mask(input.title);
  const vector = deps.embedOf ? await deps.embedOf(`${title}\n${store.mask(input.content)}`).catch(() => null) : null;
  const out = store.correct(id, input, vector, deps.today(), "correction");
  const memoryId = "live" in out ? out.live.id : out.scheduled.id;
  deps.onDecision?.({ source: "correction", outcome: "live" in out ? "superseded" : "scheduled", relationship: "conflict", judge: "not_asked", memoryId });
  return out;
}

/** The configured judge model through `complete`; null on any throw (timeout, abort, bad response) or unreadable answer. */
export function makeJudge(own: OwnCallDeps, judgeModel: string): Judge {
  return async (incoming, existing, deadline) => {
    try {
      const prompt = judgePrompt(incoming, existing, new Date().toISOString().slice(0, 10));
      const out = await complete(own, { model: judgeModel, ...prompt, maxTokens: 1024, purpose: "judge", timeoutMs: JUDGE_CALL_TIMEOUT_MS, signal: deadline });
      return readRelationship(out.text);
    } catch {
      return null;
    }
  };
}
