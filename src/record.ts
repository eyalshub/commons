import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ContextResult } from "./context.ts";
import type { PricedRow } from "./cost.ts";
import type { Identity } from "./identity.ts";
import { redactCount } from "./redact.ts";
import type { RequestShape } from "./shape.ts";
import { LEGACY_RUN } from "./runs.ts";

export type Usage = { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null };
export type TypedError = {
  code: string;
  owner: "client" | "commons" | "provider";
  retry: "never" | "backoff" | "input_change" | "unknown";
  status?: number;
  message?: string;
};
/** What the engine decided for one request, written to request_meta beside its row (M6 §9.1). */
export type RequestMeta = {
  profile?: string | null;
  identitySource?: string | null;
  routeSource?: "alias" | "catalog" | "passthrough" | null;
  providerKind: "anthropic" | "openai" | "unknown";
  translated?: boolean;
  parseFault?: string | null;
  droppedFields?: string[];
  lostRace?: boolean;
  commonsMs?: number | null;
  identityMs?: number | null;
  routeMs?: number | null;
  contextMs?: number | null;
  embedMs?: number | null;
  uiMemory?: boolean;
  reflectionRunId?: string | null;
  shape?: RequestShape | null; // M10.6 §3.1: the client body's tools and system sizes; absent or null = the columns stay NULL
};
export type RequestRecord = {
  identity: Identity;
  at: string;
  endpoint: "messages" | "count_tokens" | "chat_completions" | "embeddings";
  origin: "client" | "commons";
  purpose?: string;
  requestedModel: string;
  servedModel: string;
  servedProvider: string;
  stream: boolean;
  requestBody: unknown;
  responseBody: unknown | null;
  delta: unknown;
  usage: Usage;
  costUsd: number | null;
  firstByteMs: number | null;
  durationMs: number;
  stopReason: string | null;
  error: TypedError | null;
  switchedFrom?: string | null; // absent = NULL
  compareGroup?: string | null;
  meta?: RequestMeta; // absent: provider_kind unknown, everything else default
};
export type ConversationRow = {
  id: string;
  session_id: string | null;
  conversation_key: string;
  client: string;
  client_version: string | null;
  project: string | null;
  first_at: string;
  last_at: string;
  request_count: number;
  turn_count: number;
  reflected_through: number;
};
export type RequestRow = {
  id: string;
  conversation_id: string;
  seq: number;
  at: string;
  endpoint: string;
  origin: string;
  purpose: string | null;
  requested_model: string;
  served_model: string;
  served_provider: string;
  stream: number;
  request_json: string | null;
  response_json: string | null;
  delta_json: string | null;
  usage_input: number | null;
  usage_output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cost_usd: number | null;
  first_byte_ms: number | null;
  duration_ms: number;
  stop_reason: string | null;
  turn_id: string | null;
  switched_from: string | null;
  compare_group: string | null;
  error_json: string | null;
};

type Opts = { trajectoriesDir: string; storeBodies: "full" | "delta" | "none"; maskSecrets: boolean; ownSecrets: string[]; runId?: string }; // runId default LEGACY_RUN

const UPSERT_CONVERSATION = `insert into conversations(id, session_id, conversation_key, client, client_version, project, first_at, last_at, request_count)
  values (?, ?, ?, ?, ?, ?, ?, ?, 1)
  on conflict(id) do update set last_at = excluded.last_at, request_count = request_count + 1, project = coalesce(project, excluded.project)
  returning request_count`;
const INSERT_REQUEST = `insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream,
  request_json, response_json, delta_json, usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, stop_reason, error_json,
  switched_from, compare_group)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_META = `insert into request_meta(request_id, run_id, ok, profile, identity_source, route_source, provider_kind, translated, parse_fault,
  dropped_fields, lost_race, commons_ms, identity_ms, route_ms, context_ms, embed_ms, redactions, ui_memory, reflection_run_id, context_status,
  tools_offered, tools_bytes, system_bytes, tools_names)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
// the names in effect for a conversation: the latest written ones (NULL rows mean "same as before")
const PREVIOUS_NAMES = `select m.tools_names from requests r join request_meta m on m.request_id = r.id
  where r.conversation_id = ? and r.seq < ? and m.tools_names is not null order by r.seq desc limit 1`;

/** Response content blocks for the JSONL line: Anthropic `content`, else the first OpenAI choice's message, else none. */
function contentOf(response: unknown): unknown[] {
  const r = response as { content?: unknown; choices?: { message?: unknown }[] } | null;
  if (Array.isArray(r?.content)) return r.content;
  const m = r?.choices?.[0]?.message;
  return m ? [m] : [];
}

export class RecordStore {
  readonly db: DatabaseSync;
  private readonly opts: Opts;
  constructor(db: DatabaseSync, opts: Opts) {
    this.db = db;
    this.opts = opts;
  }

  /** One context_items row per candidate of a request's retrieval (M6 §9.1); insert or ignore. The caller fails open. */
  writeContextItems(requestId: string, items: ContextResult["candidates"]): void {
    const insert = this.db.prepare("insert or ignore into context_items(request_id, memory_id, rank, score, cosine, keyword, injected) values (?, ?, ?, ?, ?, ?, ?)");
    for (const c of items) insert.run(requestId, c.memoryId, c.rank, c.score, c.cosine, c.keyword, c.injected ? 1 : 0);
  }

  /** The masking `write` applies to every stored body; run it on any text before it is stored or cut. */
  mask(text: string): string {
    return this.masked(text).text;
  }

  private masked(text: string): { text: string; count: number } {
    return this.opts.maskSecrets ? redactCount(text, this.opts.ownSecrets) : { text, count: 0 };
  }

  /** tools_offered, tools_bytes, system_bytes, tools_names; tools_names NULL when unchanged since the conversation's previous request. Any error: all NULL. */
  private shapeColumns(conversationId: string, seq: number, shape: RequestShape | null | undefined): (number | string | null)[] {
    if (!shape) return [null, null, null, null];
    try {
      const names = shape.toolNames.join(",");
      const previous = this.db.prepare(PREVIOUS_NAMES).get(conversationId, seq) as { tools_names: string } | undefined;
      return [shape.toolsOffered, shape.toolsBytes, shape.systemBytes, previous?.tools_names === names ? null : names];
    } catch {
      return [null, null, null, null]; // recording the shape never fails the request
    }
  }

  write(rec: RequestRecord): { requestId: string; seq: number; conversationId: string } {
    const id = rec.identity;
    const { opts, db } = this;
    const requestId = `rq_${randomBytes(8).toString("hex")}`;
    const request = this.masked(JSON.stringify(rec.requestBody ?? null));
    const response = this.masked(JSON.stringify(rec.responseBody ?? null));
    const deltaMasked = this.masked(JSON.stringify(rec.delta ?? null));
    const [requestJson, responseJson, deltaJson] = [request.text, response.text, deltaMasked.text];
    const errorJson = rec.error ? this.masked(JSON.stringify(rec.error)) : null; // masked: upstream.unreachable carries the fetch message
    // values masked across the bodies this write stores
    const redactions = (opts.storeBodies === "full" ? request.count + response.count : 0) + (opts.storeBodies === "none" ? 0 : deltaMasked.count) + (errorJson?.count ?? 0);
    const body = rec.requestBody as { tools?: unknown; messages?: unknown } | null;
    const delta = JSON.parse(deltaJson);
    const line = {
      seq: 0,
      at: rec.at,
      endpoint: rec.endpoint,
      client: { name: id.client, version: id.clientVersion ?? null, sessionId: id.sessionId ?? null },
      model: { requested: rec.requestedModel, served: rec.servedModel, provider: rec.servedProvider },
      stream: rec.stream,
      request: {
        toolCount: Array.isArray(body?.tools) ? body.tools.length : 0,
        messageCount: Array.isArray(body?.messages) ? body.messages.length : 0,
        new: Array.isArray(delta) ? delta : delta == null ? [] : [delta],
      },
      response: {
        status: rec.error?.status ?? (rec.responseBody == null ? null : 200),
        stopReason: rec.stopReason,
        content: contentOf(JSON.parse(responseJson)),
        usage: rec.usage,
        costUsd: rec.costUsd,
        firstByteMs: rec.firstByteMs,
        durationMs: rec.durationMs,
      },
      ...(rec.error ? { error: { code: rec.error.code, owner: rec.error.owner, retry: rec.error.retry } } : {}),
    };
    let result: { requestId: string; seq: number; conversationId: string };
    try {
      db.exec("begin");
      const { request_count: seq } = db
        .prepare(UPSERT_CONVERSATION)
        .get(id.conversationId, id.sessionId ?? null, id.conversationKey, id.client, id.clientVersion ?? null, id.project ?? null, rec.at, rec.at) as {
        request_count: number;
      };
      db.prepare(INSERT_REQUEST).run(
        requestId, id.conversationId, seq, rec.at, rec.endpoint, rec.origin, rec.purpose ?? null,
        rec.requestedModel, rec.servedModel, rec.servedProvider, rec.stream ? 1 : 0,
        opts.storeBodies === "full" ? requestJson : null,
        opts.storeBodies === "full" ? responseJson : null,
        opts.storeBodies === "none" ? null : deltaJson,
        rec.usage.input, rec.usage.output, rec.usage.cache_read, rec.usage.cache_write, rec.costUsd,
        rec.firstByteMs, rec.durationMs, rec.stopReason, errorJson?.text ?? null,
        rec.switchedFrom ?? null, rec.compareGroup ?? null,
      );
      const m = rec.meta;
      const shape = this.shapeColumns(id.conversationId, seq, m?.shape);
      db.prepare(INSERT_META).run(
        requestId, opts.runId ?? LEGACY_RUN, rec.error ? 0 : 1, m?.profile ?? null, m?.identitySource ?? null, m?.routeSource ?? null,
        m?.providerKind ?? "unknown", m?.translated ? 1 : 0, m?.parseFault ?? null, m?.droppedFields?.length ? JSON.stringify(m.droppedFields) : null,
        m?.lostRace ? 1 : 0, m?.commonsMs ?? null, m?.identityMs ?? null, m?.routeMs ?? null, m?.contextMs ?? null, m?.embedMs ?? null,
        redactions, m?.uiMemory ? 1 : 0, m?.reflectionRunId ?? null, (rec.delta as { context?: { status?: string } } | null)?.context?.status ?? null,
        ...shape,
      );
      // the client's first row wins; an own call (a request-path embedding written first) knows neither project source nor profile
      if (rec.origin === "client")
        db.prepare("insert or ignore into conversation_meta(conversation_id, profile, first_text_hash, project_source) values (?, ?, ?, ?)").run(
          id.conversationId, m?.profile ?? null, id.firstTextHash ?? null, id.projectSource ?? "none",
        );
      line.seq = seq;
      db.exec("commit");
      result = { requestId, seq, conversationId: id.conversationId };
    } catch (e) {
      try {
        db.exec("rollback");
      } catch {
        /* the connection is gone; nothing to roll back */
      }
      const err: TypedError = { code: "record.write_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) };
      throw Object.assign(new Error(err.message), err);
    }
    // after the commit: a failed commit leaves no orphan line, and a failed append never undoes a stored row (it is reported on stderr)
    try {
      mkdirSync(opts.trajectoriesDir, { recursive: true });
      appendFileSync(join(opts.trajectoriesDir, `${id.conversationId}.jsonl`), JSON.stringify(line) + "\n");
    } catch (e) {
      console.error(JSON.stringify({ code: "record.jsonl_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e), conversationId: id.conversationId }));
    }
    return result;
  }

  /**
   * The conversation row, created ahead of its first `write` when missing (request_count 0, which `write` then counts),
   * so rows that reference it (context_blocks) can be stored before the response; returns its project.
   */
  ensureConversation(id: Identity, at: string): string | null {
    const row = this.db
      .prepare(`insert into conversations(id, session_id, conversation_key, client, client_version, project, first_at, last_at, request_count)
        values (?, ?, ?, ?, ?, ?, ?, ?, 0) on conflict(id) do update set project = coalesce(project, excluded.project) returning project`)
      .get(id.conversationId, id.sessionId ?? null, id.conversationKey, id.client, id.clientVersion ?? null, id.project ?? null, at, at) as { project: string | null };
    return row.project;
  }

  conversation(id: string): ConversationRow | undefined {
    return this.db.prepare("select * from conversations where id = ?").get(id) as ConversationRow | undefined;
  }

  /** `requests` with each row's request_meta provider kind and its engine run's price snapshot (null for a row without request_meta); ordered by seq. */
  pricedRows(conversationId: string): PricedRow[] {
    return this.db
      .prepare(
        `select r.*, m.provider_kind, e.price_json from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id
         where r.conversation_id = ? order by r.seq`,
      )
      .all(conversationId) as PricedRow[];
  }

  /** Ordered by seq. */
  requests(conversationId: string): RequestRow[] {
    return this.db.prepare("select * from requests where conversation_id = ? order by seq").all(conversationId) as RequestRow[];
  }

  updateTurn(requestId: string, turnId: string | null): void {
    this.db.prepare("update requests set turn_id = ? where id = ?").run(turnId, requestId);
  }
}
