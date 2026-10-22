import type { DatabaseSync } from "node:sqlite";
import { CatalogError, type Catalog, type Format } from "../catalog.ts";
import { turnKey, withStoredBlocks } from "../context.ts";
import { prepareBody } from "../forward.ts";
import { personText } from "../turns.ts";

type Row = { at: string; endpoint: string; conversation_id: string; served_model: string; request_json: string | null; delta_json: string | null; translated: number | null };
type Failed = { ok: false; reason: string };
/** The client's body with its memory blocks, in the client's format: what compare and the memory_baseline eval send on. `memoryIds`: every memory of the blocks re-inserted. */
export type ClientBody = { ok: true; body: Record<string, unknown>; format: Format; servedModel: string; translated: boolean | null; memoryIds: string[] };

/**
 * The client's body (masked as stored) with every context block of its conversation re-inserted as applyContext does. A block counts when
 * it was stored by the request's `at`, or when it is this request's own retrieval (status ok or cached): a request stores its block after it
 * arrived. `memoryIds` are the memories of every block re-inserted (earlier turns' and the request's own).
 */
export function rebuildClientBody(db: DatabaseSync, requestId: string): ClientBody | Failed {
  const row = db
    .prepare("select r.at, r.endpoint, r.conversation_id, r.served_model, r.request_json, r.delta_json, m.translated from requests r left join request_meta m on m.request_id = r.id where r.id = ?")
    .get(requestId) as Row | undefined;
  if (!row) return { ok: false, reason: `request ${requestId} not found` };
  if (row.request_json === null) return { ok: false, reason: `request ${requestId} has no stored body (trajectory.store_bodies is not full)` };
  if (row.endpoint === "embeddings") return { ok: false, reason: `request ${requestId} is an embedding: Commons built it, nothing was forwarded` };
  const format: Format = row.endpoint === "chat_completions" ? "openai" : "anthropic";
  let body = JSON.parse(row.request_json) as Record<string, unknown>;
  const context = (JSON.parse(row.delta_json ?? "null") as { context?: { status?: string; items?: string[] } } | null)?.context;
  const own = context?.status === "ok" || context?.status === "cached";
  const memoryIds = new Set<string>();
  if (context) {
    // applyContext ran (memory on, not a side call): the newest user message's key, after trailing system messages, as deltaOf finds it
    const messages = (Array.isArray(body.messages) ? body.messages : []) as { role?: string; content?: unknown }[];
    let end = messages.length;
    while (end > 0 && messages[end - 1]!.role === "system") end--;
    const ownKey = own ? turnKey(personText(messages[end - 1]?.content)) : null;
    const blocks = new Map(
      (db.prepare("select turn_key, block, item_ids, created_at from context_blocks where conversation_id = ?").all(row.conversation_id) as { turn_key: string; block: string; item_ids: string; created_at: string }[])
        .filter((b) => b.created_at <= row.at || b.turn_key === ownKey)
        .map((b) => [b.turn_key, b]),
    );
    body = withStoredBlocks(body, format, (key) => {
      const b = blocks.get(key);
      if (b?.block) for (const id of JSON.parse(b.item_ids) as string[]) memoryIds.add(id);
      return b?.block;
    });
  }
  return { ok: true, body, format, servedModel: row.served_model, translated: row.translated === null ? null : row.translated === 1, memoryIds: [...memoryIds] };
}

/** §9.5: what the provider received, from stored data only: the client body with its blocks, then prepareBody's model, provider edits and translation. */
export function rebuildForwarded(db: DatabaseSync, catalog: Catalog, requestId: string): { ok: true; body: Record<string, unknown> } | Failed {
  const client = rebuildClientBody(db, requestId);
  if (!client.ok) return client;
  const { format, servedModel } = client;
  let resolved;
  try {
    resolved = catalog.resolve(servedModel, format);
  } catch (e) {
    if (e instanceof CatalogError) return { ok: false, reason: `the catalog no longer serves ${servedModel}: ${e.message}` };
    throw e;
  }
  const translated = format === "anthropic" && resolved.provider.kind === "openai";
  if (client.translated !== null && translated !== client.translated) return { ok: false, reason: `${servedModel} is now served by a provider of another kind than when the request was made` };
  return { ok: true, body: prepareBody({ resolved, format, body: client.body, headers: {}, signal: new AbortController().signal }) };
}
