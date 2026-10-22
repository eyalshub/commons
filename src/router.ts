import type { DatabaseSync } from "node:sqlite";
import type { Catalog, Format, Resolved } from "./catalog.ts";

export const AUTO_ALIAS = "commons-auto";
export const BINDING_TTL_MS = 86_400_000;
export type Routed = { resolved: Resolved; switchedFrom: string | null };

/** Compare-and-set of the conversation's binding: it changes only while bound_model is still `old`. Returns the bound model read back. */
export function bind(db: DatabaseSync, conversationId: string, old: string | null, model: string, now: string): string {
  db.prepare("update conversations set bound_model = ?, bound_at = ? where id = ? and bound_model is ?").run(model, now, conversationId, old);
  const row = db.prepare("select bound_model from conversations where id = ?").get(conversationId) as { bound_model: string | null } | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  return row.bound_model ?? model;
}

/**
 * `commons-auto` keeps the conversation on its bound model while that model is in the catalog and the binding was used
 * within BINDING_TTL_MS (each use slides it); otherwise it binds the alias's pick. Every other name resolves statelessly.
 */
export function route(db: DatabaseSync, catalog: Catalog, req: { name: string; format: Format; conversationId: string; now: string }): Routed {
  const { name, format, conversationId, now } = req;
  if (name !== AUTO_ALIAS) return { resolved: catalog.resolve(name, format), switchedFrom: null };

  const row = db.prepare("select bound_model, bound_at from conversations where id = ?").get(conversationId) as
    | { bound_model: string | null; bound_at: string | null }
    | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  let { bound_model: bound, bound_at: at } = row;
  for (;;) {
    if (bound && at && catalog.has(bound) && Date.parse(now) - Date.parse(at) <= BINDING_TTL_MS) {
      const kept = catalog.resolve(bound, format);
      // an OpenAI client is not translated to an anthropic-kind model (D1 = A): it gets the stateless pick and leaves the binding as is
      if (format === "openai" && kept.provider.kind === "anthropic") return { resolved: catalog.resolve(name, format), switchedFrom: null };
      db.prepare("update conversations set bound_at = ? where id = ?").run(now, conversationId);
      return { resolved: { ...kept, requested: name, source: "alias" }, switchedFrom: null };
    }
    const pick = catalog.resolve(name, format);
    if (pick.source === "passthrough") return { resolved: pick, switchedFrom: null }; // no commons-auto alias configured: nothing to bind
    const won = bind(db, conversationId, bound, pick.model, now);
    if (won === pick.model) return { resolved: pick, switchedFrom: bound && bound !== won ? bound : null };
    // another request bound first: keep its model
    bound = won;
    at = now;
  }
}
