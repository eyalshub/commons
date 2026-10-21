import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "./identity.ts";
import { redactSecrets } from "./redact.ts";

export type Usage = { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null };
export type TypedError = {
  code: string;
  owner: "client" | "commons" | "provider";
  retry: "never" | "backoff" | "input_change" | "unknown";
  status?: number;
  message?: string;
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

type Opts = { trajectoriesDir: string; storeBodies: "full" | "delta" | "none"; maskSecrets: boolean; ownSecrets: string[] };

const UPSERT_CONVERSATION = `insert into conversations(id, session_id, conversation_key, client, client_version, project, first_at, last_at, request_count)
  values (?, ?, ?, ?, ?, ?, ?, ?, 1)
  on conflict(id) do update set last_at = excluded.last_at, request_count = request_count + 1, project = coalesce(project, excluded.project)
  returning request_count`;
const INSERT_REQUEST = `insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream,
  request_json, response_json, delta_json, usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, stop_reason, error_json,
  switched_from, compare_group)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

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

  /** The masking `write` applies to every stored body; run it on any text before it is stored or cut. */
  mask(text: string): string {
    return this.opts.maskSecrets ? redactSecrets(text, this.opts.ownSecrets) : text;
  }

  private json(body: unknown): string {
    return this.mask(JSON.stringify(body ?? null));
  }

  write(rec: RequestRecord): { requestId: string; seq: number; conversationId: string } {
    const id = rec.identity;
    const { opts, db } = this;
    const requestId = `rq_${randomBytes(8).toString("hex")}`;
    const requestJson = this.json(rec.requestBody);
    const responseJson = this.json(rec.responseBody);
    const deltaJson = this.json(rec.delta);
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
        rec.firstByteMs, rec.durationMs, rec.stopReason, rec.error ? this.json(rec.error) : null, // masked: upstream.unreachable carries the fetch message
        rec.switchedFrom ?? null, rec.compareGroup ?? null,
      );
      line.seq = seq;
      mkdirSync(opts.trajectoriesDir, { recursive: true });
      appendFileSync(join(opts.trajectoriesDir, `${id.conversationId}.jsonl`), JSON.stringify(line) + "\n");
      db.exec("commit");
      return { requestId, seq, conversationId: id.conversationId };
    } catch (e) {
      try {
        db.exec("rollback");
      } catch {
        /* the connection is gone; nothing to roll back */
      }
      const err: TypedError = { code: "record.write_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) };
      throw Object.assign(new Error(err.message), err);
    }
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

  /** Ordered by seq. */
  requests(conversationId: string): RequestRow[] {
    return this.db.prepare("select * from requests where conversation_id = ? order by seq").all(conversationId) as RequestRow[];
  }

  updateTurn(requestId: string, turnId: string | null): void {
    this.db.prepare("update requests set turn_id = ? where id = ?").run(turnId, requestId);
  }
}
