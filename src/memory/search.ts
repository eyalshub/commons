import type { MemoryRow, MemoryStore } from "./store.ts";

/** `conversationId`: the conversation the embedding serves, so its own-call row is recorded there (M6 §9.1); none = cv_commons. */
export type EmbedOf = ((text: string, conversationId?: string) => Promise<Float32Array | null>) | null;
/** `keyword` is the keyword term (1 when an FTS hit, else 0); always set by searchMemories, optional only so hand-built hits type-check. */
export type MemoryHit = MemoryRow & { score: number; cosine: number | null; keyword?: number; belowFloor?: true };

/** Rows whose cosine with the query falls under this are dropped (spec §10.4; a starting point, set with the search tests). */
export const COSINE_FLOOR = 0.35;
/** How many below-floor rows `withBelowFloor` returns after the hits (M6 D6). */
export const BELOW_FLOOR_KEEP = 8;
/** Two hits whose embeddings have at least this cosine are near-duplicates (M10 Stage 1: measured by eval-retrieval, dropped by search). */
export const DUP_COSINE = 0.92;
const VECTOR_WEIGHT = 0.7;
const KEYWORD_WEIGHT = 0.3;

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

/**
 * Visible rows (active + scheduled of the project plus global) scored 0.7 × cosine + 0.3 × keyword hit;
 * without a query vector, the top `limit` FTS hits in bm25 order with score 1 − position/N, read by id so no
 * vector is scanned. A row with no vector, one of another dimension, or one with NaN in it, is scored on the
 * keyword term alone. `withBelowFloor` appends up to BELOW_FLOOR_KEEP rows under the floor (highest cosine first, marked `belowFloor`),
 * for inspection only: they are never injected. Keyword-only search has no cosine, so no below-floor rows.
 */
export async function searchMemories(
  store: MemoryStore, embedOf: EmbedOf, q: { query: string; project: string | null; limit?: number; withBelowFloor?: boolean; conversationId?: string },
): Promise<MemoryHit[]> {
  const limit = q.limit ?? 5;
  const vector = embedOf ? await embedOf(q.query, q.conversationId) : null;
  if (!vector) {
    const hits = store.keyword(q.query, q.project, limit);
    return hits.map((h, i) => ({ ...store.get(h.id)!, score: 1 - i / hits.length, cosine: null, keyword: 1 }));
  }
  const rows = store.visible(q.project);
  if (rows.length === 0) return [];
  const hit = new Set(store.keyword(q.query, q.project, rows.length).map((h) => h.id));
  const scored: MemoryHit[] = [];
  const below: MemoryHit[] = [];
  for (const row of rows) {
    const raw = row.embedding && row.embedding.length === vector.length ? cosine(row.embedding, vector) : NaN;
    const c = Number.isNaN(raw) ? null : raw;
    const keyword = hit.has(row.id) ? 1 : 0;
    const score = VECTOR_WEIGHT * (c ?? 0) + KEYWORD_WEIGHT * keyword;
    if (c !== null && c < COSINE_FLOOR) {
      if (q.withBelowFloor) below.push({ ...row, score, cosine: c, keyword, belowFloor: true });
    } else if (score > 0) scored.push({ ...row, score, cosine: c, keyword });
  }
  const hits = scored.sort((a, b) => b.score - a.score).slice(0, limit);
  return q.withBelowFloor ? [...hits, ...below.sort((a, b) => b.cosine! - a.cosine!).slice(0, BELOW_FLOOR_KEEP)] : hits;
}
