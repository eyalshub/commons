import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import { CatalogError, type Catalog, type Format, type Resolved } from "./catalog.ts";
import type { Config } from "./config.ts";
import { applyContext, type ContextDeps, type ContextResult } from "./context.ts";
import { errorBody } from "./errors.ts";
import type { EventInput } from "./events.ts";
import { forward } from "./forward.ts";
import { identify } from "./identity.ts";
import { matchProfile } from "./profiles.ts";
import type { RecordStore, RequestRecord, TypedError } from "./record.ts";
import { AUTO_ALIAS, route as routeModel } from "./router.ts";
import { deltaOf, type TurnTracker } from "./turns.ts";

type Log = (e: TypedError, ids?: { conversationId?: string; requestId?: string }) => void;
export type ServerDeps = {
  config: Config; catalog: Catalog; store: RecordStore; turns: TurnTracker; context?: ContextDeps; log?: Log;
  event?: (e: EventInput) => void; // refusals before any row (M6 Task 2)
  onRequest?: (status: number, rec: RequestRecord) => void;
};

const BODY_LIMIT = 20 * 1024 * 1024;
const JSON_HDR = { "content-type": "application/json" };

const ROUTES: Record<string, { format: Format; endpoint: RequestRecord["endpoint"] }> = {
  "/v1/messages": { format: "anthropic", endpoint: "messages" },
  "/v1/messages/count_tokens": { format: "anthropic", endpoint: "count_tokens" },
  "/v1/chat/completions": { format: "openai", endpoint: "chat_completions" },
};

// unknown fields pass through untouched: the body is forwarded, not reshaped
const SCHEMAS: Record<Format, z.ZodTypeAny> = {
  anthropic: z
    .object({ model: z.string(), messages: z.array(z.unknown()), system: z.unknown().optional(), tools: z.array(z.unknown()).optional(), stream: z.boolean().optional(), metadata: z.unknown().optional() })
    .passthrough(),
  openai: z.object({ model: z.string(), messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional(), stream: z.boolean().optional() }).passthrough(),
};

function reply(res: ServerResponse, format: Format, status: number, code: string, message: string): void {
  res.writeHead(status, JSON_HDR);
  res.end(errorBody(format, status, code, message));
}

/** The whole body as text, or null once it passes the limit (the rest is drained and ignored). */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      if (size > BODY_LIMIT) return;
      size += c.length;
      if (size > BODY_LIMIT) resolve(null);
      else chunks.push(c);
    });
    req.on("end", () => resolve(size > BODY_LIMIT ? null : Buffer.concat(chunks).toString()));
    // a client that drops the connection mid-upload (ECONNRESET, aborted) is a client.aborted, nothing more
    const aborted = () => reject({ code: "client.aborted", owner: "client", retry: "never" } satisfies TypedError);
    req.on("error", aborted);
    req.on("close", () => {
      if (!req.complete) aborted();
    });
  });
}

const typed = (e: unknown, code: string): TypedError => {
  const t = e as Partial<TypedError> & { message?: string };
  return { code: t.code ?? code, owner: t.owner ?? "commons", retry: t.retry ?? "unknown", message: t.message };
};

const defaultLog = (e: TypedError) => console.error(JSON.stringify(e));

async function handle(deps: ServerDeps, log: Log, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = (req.url ?? "").split("?")[0]!;
  // a pre-forward refusal: no row, one refusal event
  const refuse = (format: Format, status: number, code: string, message: string, conversationId?: string) => {
    deps.event?.({ kind: "refusal", code, owner: "client", message, ...(conversationId ? { conversationId } : {}) });
    reply(res, format, status, code, message);
  };
  if (req.method === "GET" && url === "/health") {
    res.writeHead(200, JSON_HDR);
    return void res.end('{"ok":true}');
  }
  // the token only picks a profile; it is never forwarded, stored or logged
  const matched = matchProfile(deps.config, req.headers);
  if (deps.config.require_token && !matched) {
    const format: Format = ROUTES[url]?.format ?? (req.headers["anthropic-version"] ? "anthropic" : "openai");
    deps.event?.({ kind: "auth", code: "auth", owner: "client", message: `no client profile matches the token of ${req.method} ${url}` });
    return reply(res, format, 401, "auth", "a client profile token is required (require_token)");
  }
  const route = req.method === "POST" ? ROUTES[url] : undefined;
  if (!route) return refuse("anthropic", 404, "not_found", `no route for ${req.method} ${url}`);
  const { format, endpoint } = route;
  const t0 = Date.now();
  // the timing split (request_meta): parts floored, the total ceiled, so commons_ms >= identity_ms + route_ms holds in whole milliseconds
  const arrival = performance.now();
  const since = (start: number) => performance.now() - start;

  // 1. parse
  const raw = await readBody(req);
  if (raw === null) return refuse(format, 413, "request_too_large", `body is over ${BODY_LIMIT} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return refuse(format, 400, "invalid_json", "body is not valid JSON");
  }
  const checked = SCHEMAS[format].safeParse(json);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    return refuse(format, 400, "invalid_request", `${issue.path.join(".") || "body"}: ${issue.message}`);
  }
  // the original object goes upstream, not zod's output: `.passthrough()` reorders keys, and the provider's cache may key on the bytes
  const body = json as Record<string, unknown> & { model: string };

  // 2. identity, 3. route
  const identityStart = performance.now();
  const identity = identify(req.headers, body, format);
  const identityMs = Math.floor(since(identityStart));
  const routeStart = performance.now();
  let resolved: Resolved | undefined;
  let switchedFrom: string | null = null;
  try {
    if (body.model === AUTO_ALIAS) {
      try {
        const at = new Date(t0).toISOString();
        deps.store.ensureConversation(identity, at);
        ({ resolved, switchedFrom } = routeModel(deps.store.db, deps.catalog, { name: body.model, format, conversationId: identity.conversationId, now: at }));
      } catch (e) {
        if (e instanceof CatalogError) throw e;
        // fail open: a busy database must not cost the client its request; the stateless pick serves it
        log({ code: "route.binding_failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) });
      }
    }
    resolved ??= deps.catalog.resolve(body.model, format);
  } catch (e) {
    return refuse(format, 400, "model_unresolved", e instanceof Error ? e.message : String(e), identity.conversationId);
  }
  const routeMs = Math.floor(since(routeStart));
  // what is not translated is refused before any call, with no row (D1 = A, D4 = A)
  const kind = resolved.provider.kind;
  if (format === "openai" && kind === "anthropic") return refuse(format, 400, "format_unsupported", `${body.model} is served by an anthropic provider; OpenAI clients are not translated`, identity.conversationId);
  if (endpoint === "count_tokens" && kind === "openai") return refuse(format, 404, "not_found_error", `count_tokens is not available for ${body.model}: its provider is openai-kind`, identity.conversationId);
  const delta = deltaOf(body, format);

  // 4. context: memory blocks go into user messages of the forwarded copy only; the record keeps the client's body
  let ctx: ContextResult | undefined;
  if (deps.config.memory.enabled && deps.context) {
    const contextStart = performance.now();
    try {
      const project = deps.store.ensureConversation(identity, new Date(t0).toISOString());
      ctx = await applyContext(deps.context, { body, format, conversationId: identity.conversationId, project, delta, endpoint });
    } catch (e) {
      // fail open like applyContext itself: a busy database must not cost the client its request
      log({ code: "context.failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) });
      ctx = { body, header: "memory=0; status=error", status: "error", items: [], contextMs: Math.round(since(contextStart)), embedMs: null, candidates: [], lostRace: false };
    }
    res.setHeader("x-commons-context", ctx.header); // merged into forward's writeHead
  }

  // 5. forward; the inbound credential is dropped here. A client disconnect before the response ends aborts the upstream
  // call: on Node 24 req "close" no longer fires once the body was consumed, so the response is watched instead.
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) ac.abort();
  });
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && k !== "x-api-key" && k !== "authorization") headers[k] = v;
  const commonsMs = Math.ceil(since(arrival));
  const captured = await forward({ resolved, format, body: ctx?.body ?? body, headers, signal: ac.signal, endpoint: endpoint === "count_tokens" ? "count_tokens" : "messages" }, res);

  // 6. record, 7. turns; failures here are logged, never sent to the client
  const rec: RequestRecord = {
    identity, at: new Date(t0).toISOString(), endpoint, origin: "client",
    requestedModel: body.model, servedModel: resolved.model, servedProvider: captured.servedProvider, stream: captured.stream,
    requestBody: body, responseBody: captured.responseBody, delta: ctx ? { ...delta, context: { status: ctx.status, items: ctx.items } } : delta,
    usage: captured.usage, costUsd: captured.costUsd, firstByteMs: captured.firstByteMs, durationMs: Date.now() - t0,
    stopReason: captured.summary.stopReason, error: captured.error, switchedFrom,
    meta: {
      profile: matched?.name ?? null, identitySource: identity.source, routeSource: body.model === AUTO_ALIAS ? "alias" : resolved.source, providerKind: kind,
      translated: captured.translated, parseFault: captured.parseFault?.code ?? null, droppedFields: captured.droppedFields,
      commonsMs, identityMs, routeMs, contextMs: ctx?.contextMs ?? null, embedMs: ctx?.embedMs ?? null, lostRace: ctx?.lostRace ?? false,
    },
  };
  deps.onRequest?.(captured.status, rec);
  // the forward's errors are logged after the write so their events carry the row's id
  const ids: { conversationId: string; requestId?: string } = { conversationId: identity.conversationId };
  try {
    const { requestId, seq, conversationId } = deps.store.write(rec);
    ids.requestId = requestId;
    if (ctx?.candidates.length) {
      try {
        deps.store.writeContextItems(requestId, ctx.candidates);
      } catch (e) {
        // evidence never costs the turn its tracking; the code is forced so the event says what failed
        log({ code: "record.context_items_failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) }, ids);
      }
    }
    if (endpoint !== "count_tokens" && !captured.error && delta.kind !== "side_call") deps.turns.apply(conversationId, requestId, seq, delta, captured.summary);
  } catch (e) {
    log(typed(e, "record.turn_failed"), ids);
  }
  if (captured.error) log(captured.error, ids);
  if (captured.parseFault) log(captured.parseFault, ids);
}

/** The gateway: POST /v1/messages, /v1/messages/count_tokens, /v1/chat/completions; GET /health. Not listening yet. */
export function createServer(deps: ServerDeps): Server {
  const log = deps.log ?? defaultLog;
  return createHttpServer((req, res) => {
    handle(deps, log, req, res).catch((e) => {
      const err = typed(e, "server.internal");
      log(err);
      if (err.code === "client.aborted") return; // nobody is listening
      if (!res.headersSent) reply(res, "anthropic", 500, "internal_error", "unexpected failure");
      else res.end();
    });
  });
}
