import type { DatabaseSync } from "node:sqlite";
import { CatalogError, type Catalog, type Format } from "../catalog.ts";
import { turnKey, withStoredBlocks } from "../context.ts";
import { prepareBody } from "../forward.ts";
import { personText } from "../turns.ts";

type Row = { at: string; endpoint: string; conversation_id: string; served_model: string; request_json: string | null; delta_json: string | null; translated: number | null };

/**
 * §9.5: what the provider received for a request, from stored data only: the client's body (masked as stored), every context block of its
 * conversation re-inserted as applyContext does, then prepareBody's model, provider edits and translation. A block counts when it was stored
 * by the request's `at`, or when it is this request's own retrieval (status ok or cached): a request stores its block after it arrived.
 */
export function rebuildForwarded(db: DatabaseSync, catalog: Catalog, requestId: string): { ok: true; body: Record<string, unknown> } | { ok: false; reason: string } {
  const row = db
    .prepare("select r.at, r.endpoint, r.conversation_id, r.served_model, r.request_json, r.delta_json, m.translated from requests r left join request_meta m on m.request_id = r.id where r.id = ?")
    .get(requestId) as Row | undefined;
  if (!row) return { ok: false, reason: `request ${requestId} not found` };
  if (row.request_json === null) return { ok: false, reason: `request ${requestId} has no stored body (trajectory.store_bodies is not full)` };
  if (row.endpoint === "embeddings") return { ok: false, reason: `request ${requestId} is an embedding: Commons built it, nothing was forwarded` };
  const format: Format = row.endpoint === "chat_completions" ? "openai" : "anthropic";
  let resolved;
  try {
    resolved = catalog.resolve(row.served_model, format);
  } catch (e) {
    if (e instanceof CatalogError) return { ok: false, reason: `the catalog no longer serves ${row.served_model}: ${e.message}` };
    throw e;
  }
  const translated = format === "anthropic" && resolved.provider.kind === "openai";
  if (row.translated !== null && translated !== (row.translated === 1)) return { ok: false, reason: `${row.served_model} is now served by a provider of another kind than when the request was made` };

  let body = JSON.parse(row.request_json) as Record<string, unknown>;
  const context = (JSON.parse(row.delta_json ?? "null") as { context?: { status?: string } } | null)?.context;
  if (context) {
    // applyContext ran (memory on, not a side call): the newest user message's key, after trailing system messages, as deltaOf finds it
    const messages = (Array.isArray(body.messages) ? body.messages : []) as { role?: string; content?: unknown }[];
    let end = messages.length;
    while (end > 0 && messages[end - 1]!.role === "system") end--;
    const own = context.status === "ok" || context.status === "cached" ? turnKey(personText(messages[end - 1]?.content)) : null;
    const blocks = new Map(
      (db.prepare("select turn_key, block, created_at from context_blocks where conversation_id = ?").all(row.conversation_id) as { turn_key: string; block: string; created_at: string }[])
        .filter((b) => b.created_at <= row.at || b.turn_key === own)
        .map((b) => [b.turn_key, b.block]),
    );
    body = withStoredBlocks(body, format, (key) => blocks.get(key));
  }
  return { ok: true, body: prepareBody({ resolved, format, body, headers: {}, signal: new AbortController().signal }) };
}
