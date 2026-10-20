import type { MemoryRow, MemoryStore } from "./store.ts";

export type EmbedOf = ((text: string) => Promise<Float32Array | null>) | null;
export type MemoryHit = MemoryRow & { score: number; cosine: number | null };

/** Rows whose cosine with the query falls under this are dropped (spec §10.4; a starting point, set with the search tests). */
export const COSINE_FLOOR = 0.35;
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
 * without a query vector, FTS order with score 1 − position/N. A row with no vector, or one of another
 * dimension, is scored on the keyword term alone.
 */
export async function searchMemories(store: MemoryStore, embedOf: EmbedOf, q: { query: string; project: string | null; limit?: number }): Promise<MemoryHit[]> {
  const limit = q.limit ?? 5;
  const rows = store.visible(q.project);
  if (rows.length === 0) return [];
  const keyword = store.keyword(q.query, q.project, rows.length).map((h) => h.id);
  const vector = embedOf ? await embedOf(q.query) : null;
  if (!vector) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    return keyword.slice(0, limit).map((id, i) => ({ ...byId.get(id)!, score: 1 - i / keyword.length, cosine: null }));
  }
  const hit = new Set(keyword);
  const scored: MemoryHit[] = [];
  for (const row of rows) {
    const c = row.embedding && row.embedding.length === vector.length ? cosine(row.embedding, vector) : null;
    if (c !== null && c < COSINE_FLOOR) continue;
    const score = VECTOR_WEIGHT * (c ?? 0) + KEYWORD_WEIGHT * (hit.has(row.id) ? 1 : 0);
    if (score > 0) scored.push({ ...row, score, cosine: c });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
