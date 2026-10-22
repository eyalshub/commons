import { randomBytes } from "node:crypto";
import { type Catalog, CatalogError, type Format } from "./catalog.ts";
import { priceRequests } from "./cost.ts";
import { COMMONS_CONVERSATION, complete, type Completion, type OwnCallDeps, send } from "./llm.ts";
import type { RecordStore, RequestRow, TypedError } from "./record.ts";

/** A recorded request's body as stored, or `body` in its place (the dashboard's rebuilt body with its memory blocks), or one prompt. */
export type CompareSource = { requestId: string; body?: Record<string, unknown> } | { prompt: string };
export type CompareDeps = { catalog: Catalog; store: RecordStore; log: (e: TypedError) => void; timeoutMs?: number; maxTokens?: number; purposePrefix?: string };
export type CompareLine = {
  model: string;
  servedProvider: string | null;
  ms: number | null;
  input: number | null;
  output: number | null;
  cost: number | null;
  reported: boolean;
  answer: string;
  error: string | null;
};
export type CompareResult = { group: string; conversationId: string; lines: CompareLine[] };

export class CompareError extends Error {
  override name = "CompareError";
}

/** One recorded request body (masked as stored) or one prompt through every model, in parallel; every refusal comes before the first call, so no partial group is written. */
export async function runCompare(deps: CompareDeps, req: { models: string[]; source: CompareSource }): Promise<CompareResult> {
  const models = [...new Set(req.models)];
  const group = `cmp_${randomBytes(8).toString("hex")}`;
  const { catalog, store, log } = deps;
  const timeoutMs = deps.timeoutMs ?? 120_000;
  const resolve = (model: string, format: Format) => {
    try {
      return catalog.resolve(model, format);
    } catch (e) {
      throw e instanceof CatalogError ? new CompareError(e.message) : e;
    }
  };

  let conversationId = COMMONS_CONVERSATION;
  let call: (own: OwnCallDeps, model: string) => Promise<Completion>;
  const source = req.source;
  if ("requestId" in source) {
    const id = source.requestId;
    const row = store.db.prepare("select * from requests where id = ?").get(id) as RequestRow | undefined;
    if (!row) throw new CompareError(`request ${id} not found`);
    if (row.endpoint !== "messages" && row.endpoint !== "chat_completions") throw new CompareError(`request ${id} is not a completion`);
    if (row.request_json === null) throw new CompareError(`request ${id} has no stored body (trajectory.store_bodies is not full)`);
    const format: Format = row.endpoint === "messages" ? "anthropic" : "openai";
    // an Anthropic body is translated for an openai-kind model (send); an OpenAI body is not translated (D1 = A)
    const mismatched = models.filter((m) => resolve(m, format).provider.kind === "anthropic" && format === "openai");
    if (mismatched.length) throw new CompareError(`${mismatched.join(", ")}: served by an anthropic provider; OpenAI bodies are not translated`);
    conversationId = row.conversation_id;
    const body = source.body ?? (JSON.parse(row.request_json) as Record<string, unknown>);
    call = (own, model) => send(own, { model, format, body, purpose: "compare", timeoutMs, compareGroup: group });
  } else {
    for (const m of models) resolve(m, "anthropic"); // complete's own resolve: a CatalogError there would reject without a code
    const maxTokens = deps.maxTokens ?? 1024;
    call = (own, model) => complete(own, { model, system: "", user: source.prompt, maxTokens, purpose: "compare", timeoutMs, compareGroup: group });
  }

  const own: OwnCallDeps = { catalog, store, conversationId, log, ...(deps.purposePrefix ? { purposePrefix: deps.purposePrefix } : {}) };
  const settled = await Promise.allSettled(models.map((m) => call(own, m)));
  const rows = store.db.prepare("select * from requests where compare_group = ? order by seq").all(group) as RequestRow[];
  const priced = priceRequests(rows, catalog).lines; // one line per row: no count_tokens row in a group
  const lines = models.map((model, i): CompareLine => {
    const k = rows.findIndex((r) => r.requested_model === model);
    const p = priced[k];
    const s = settled[i]!;
    const priceOf = { cost: p && !p.unknown ? (p.reported ?? p.computed) : null, reported: !!p && p.reported !== null };
    if (s.status === "fulfilled") {
      const c = s.value;
      return { model, servedProvider: c.servedProvider, ms: c.ms, input: c.usage.input, output: c.usage.output, ...priceOf, answer: c.text, error: null };
    }
    const reason = s.reason as Partial<TypedError> & Error;
    return { model, servedProvider: null, ms: null, input: null, output: null, ...priceOf, answer: "", error: reason.code ?? reason.message };
  });
  return { group, conversationId, lines };
}

const dash = (v: string | number | null) => (v === null ? "-" : String(v));

export function renderCompareTable(r: CompareResult): string {
  const head = ["model", "provider", "ms", "input", "output", "cost", "answer"];
  const body = r.lines.map((l) => [
    l.model, dash(l.servedProvider), dash(l.ms), dash(l.input), dash(l.output),
    l.cost === null ? "unknown" : `$${l.cost.toFixed(6)}${l.reported ? " (reported)" : ""}`,
    l.error !== null ? `error ${l.error}` : l.answer.replace(/\s+/g, " ").trim().slice(0, 200),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)));
  const fmt = (row: string[]) => row.map((c, i) => ([2, 3, 4].includes(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join("  ").trimEnd();
  return [`compare ${r.group}  conversation ${r.conversationId}`, fmt(head), ...body.map(fmt)].join("\n") + "\n";
}
