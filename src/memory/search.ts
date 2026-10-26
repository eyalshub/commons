import type { MemoryRow, MemoryStore } from "./store.ts";

/** `conversationId`: the conversation the embedding serves, so its own-call row is recorded there (M6 §9.1); none = cv_commons. */
export type EmbedOf = ((text: string, conversationId?: string) => Promise<Float32Array | null>) | null;
/** `keyword` is the keyword term, 1 − (bm25 rank − 1) / KEYWORD_TOP for a row in the top KEYWORD_TOP FTS hits, else 0; always set by searchMemories, optional only so hand-built hits type-check. */
export type MemoryHit = MemoryRow & { score: number; cosine: number | null; keyword?: number; belowFloor?: true };

/** Rows whose cosine with the query falls under this are dropped (spec §10.4; a starting point, set with the search tests). */
export const COSINE_FLOOR = 0.35;
/** How many below-floor rows `withBelowFloor` returns after the hits (M6 D6). */
export const BELOW_FLOOR_KEEP = 8;
/** Two hits whose embeddings have at least this cosine are near-duplicates (M10 Stage 1: measured by eval-retrieval, dropped by search). */
export const DUP_COSINE = 0.92;
const VECTOR_WEIGHT = 0.7;
const KEYWORD_WEIGHT = 0.3;
/** FTS hits ranked past this get no keyword credit: the term then separates the few best keyword matches instead of marking every row that shares a word (M10 Stage 1). */
const KEYWORD_TOP = 20;

/** Cosine similarity; 0 when either vector has no length. Lengths must match. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError(`cosine: ${a.length} vs ${b.length} dimensions`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const sameShape = (a: Float32Array | null, b: Float32Array | null): a is Float32Array => !!a && !!b && a.length === b.length;

/**
 * Walking down by score, a row whose embedding is within DUP_COSINE of a kept row is skipped; rows without an embedding are never skipped.
 * A scheduled row and the active row it will replace (`superseded_by` links them) are never duplicates of each other: M2 injects the
 * scheduled value `(from <date>)` next to the current one, and the two embed alike. Stops at `limit` kept rows.
 */
function dedup(sorted: MemoryHit[], limit: number): MemoryHit[] {
  const kept: MemoryHit[] = [];
  const linked = (a: MemoryHit, b: MemoryHit) => a.superseded_by === b.id || b.superseded_by === a.id;
  for (const h of sorted) {
    if (kept.length === limit) break;
    if (!kept.some((k) => !linked(k, h) && sameShape(k.embedding, h.embedding) && cosine(k.embedding, h.embedding!) >= DUP_COSINE)) kept.push(h);
  }
  return kept;
}

/**
 * Visible rows (active + scheduled of the project plus global) scored 0.7 × cosine + 0.3 × keyword, where keyword is the bm25 rank term
 * over the top KEYWORD_TOP FTS hits (1 for rank 1, down to 0.05 for rank 20, 0 outside); sorted by score, near-duplicates (DUP_COSINE)
 * of a kept hit skipped, then the top `limit`. Without a query vector the candidates are the FTS hits alone, read by id so no vector is
 * scanned, scored on the keyword term with the same dedup. A row with no vector, one of another dimension, or one with NaN in it, is scored
 * on the keyword term alone. `withBelowFloor` appends up to BELOW_FLOOR_KEEP rows under the floor (highest cosine first, marked `belowFloor`),
 * for inspection only: they are never injected. Keyword-only search has no cosine, so no below-floor rows.
 */
export async function searchMemories(
  store: MemoryStore, embedOf: EmbedOf, q: { query: string; project: string | null; limit?: number; withBelowFloor?: boolean; conversationId?: string },
): Promise<MemoryHit[]> {
  const limit = q.limit ?? 5;
  const vector = embedOf ? await embedOf(q.query, q.conversationId) : null;
  const keyword = new Map(store.keyword(q.query, q.project, KEYWORD_TOP).map((h, i) => [h.id, 1 - i / KEYWORD_TOP]));
  const rows = vector ? store.visible(q.project) : [...keyword.keys()].map((id) => store.get(id)!);
  const scored: MemoryHit[] = [];
  const below: MemoryHit[] = [];
  for (const row of rows) {
    const raw = vector && sameShape(row.embedding, vector) ? cosine(row.embedding, vector) : NaN;
    const c = Number.isNaN(raw) ? null : raw;
    const k = keyword.get(row.id) ?? 0;
    const score = VECTOR_WEIGHT * (c ?? 0) + KEYWORD_WEIGHT * k;
    if (c !== null && c < COSINE_FLOOR) {
      if (q.withBelowFloor) below.push({ ...row, score, cosine: c, keyword: k, belowFloor: true });
    } else if (score > 0) scored.push({ ...row, score, cosine: c, keyword: k });
  }
  const hits = dedup(scored.sort((a, b) => b.score - a.score), limit);
  return q.withBelowFloor ? [...hits, ...below.sort((a, b) => b.cosine! - a.cosine!).slice(0, BELOW_FLOOR_KEEP)] : hits;
}
