import type { Format, Resolved } from "./catalog.ts";
import { reasonOf, type Attempt } from "./fallback.ts";
import type { TypedError, Usage } from "./record.ts";
import { sseEvents } from "./sse.ts";
import { toAnthropicError, toAnthropicMessage } from "./translate/anthropic.ts";
import { toOpenAIRequest } from "./translate/openai.ts";
import { anthropicStream } from "./translate/stream.ts";
import type { ResponseSummary } from "./turns.ts";

export type UpstreamRequest = {
  resolved: Resolved;
  format: Format;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  signal: AbortSignal;
  session?: string; // the conversation id; sent as the OpenAI `user` when the provider has session_user (OpenClaw Stage B)
  endpoint?: "messages" | "count_tokens"; // anthropic only; default messages
  fallback?: Resolved; // M7: tried once when `resolved` fails before its first byte (429, 5xx, no connection); never after
  onAttempt?: (a: Attempt) => void; // M7: called as soon as the first attempt is classified as failed, before the fallback runs (the server cools the model here)
  headersTimeoutMs?: number; // default HEADERS_TIMEOUT_MS; tests set it short
};

/** A stream request with no response headers by then is aborted as upstream.unreachable (a fallback-class failure). */
export const HEADERS_TIMEOUT_MS = 60_000;

export type Captured = {
  status: number;
  stream: boolean;
  summary: ResponseSummary;
  usage: Usage;
  costUsd: number | null;
  servedModel: string; // the model of the attempt that answered
  servedProvider: string;
  attempts: Attempt[]; // the failed first attempt, when the fallback ran
  retryAfter: string | null; // the answering attempt's Retry-After header (M7 review: a failed fallback model is cooled by it)
  firstByteMs: number | null;
  responseBody: unknown | null;
  error: TypedError | null;
  parseFault: TypedError | null; // a frame Commons could not assemble; the caller logs it, the row is not an error
  translated: boolean; // an Anthropic client on an OpenAI-kind provider
  droppedFields: string[]; // what translation dropped, both directions (toOpenAIRequest, toAnthropicMessage, anthropicStream)
};

type Sink = { writeHead(status: number, headers: Record<string, string>): void; write(chunk: Uint8Array): void; end(): void };
type Obj = Record<string, any>;

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const nullUsage = (): Usage => ({ input: null, output: null, cache_read: null, cache_write: null });
const parseArgs = (s: string): unknown => { try { return JSON.parse(s); } catch { return s; } };
/** An Anthropic client on an OpenAI-kind provider (D1 = A: the only direction translated). */
const translating = (req: UpstreamRequest): boolean => req.format === "anthropic" && req.resolved.provider.kind === "openai";

/** The body as sent upstream: translated when the formats differ (what was dropped goes to `dropped`), then the plan's allowed edits only; the input is not touched. */
export function prepareBody(req: UpstreamRequest, dropped?: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(translating(req) ? toOpenAIRequest(req.body, dropped) : req.body), model: req.resolved.model };
  const { kind, url } = req.resolved.provider;
  if (kind === "openai" && out.stream === true) out.stream_options = { ...(out.stream_options as Obj), include_usage: true };
  if (url?.includes("openrouter.ai")) out.usage = { ...(out.usage as Obj), include: true };
  if (req.resolved.provider.session_user && req.session) out.user = req.session; // one OpenClaw session per chat; replaces a client-wide `user`
  if (req.resolved.provider.strip_tools) stripTools(out); // a chat UI's tools would run on the host, outside the agent's sandbox (OpenClaw Stage 0b)
  // shortcut: OpenAI's gpt-6 family rejects max_tokens, and tools while reasoning is on (chat completions); widen the prefix when a new family does the same.
  // gpt-6.1-sol and gpt-6-astra also reject "none", so they cannot take tools here at all (2026-11-19): that needs /v1/responses.
  if (kind === "openai" && req.resolved.model.startsWith("gpt-6")) {
    if (out.max_tokens !== undefined && out.max_completion_tokens === undefined) { out.max_completion_tokens = out.max_tokens; delete out.max_tokens; }
    if (Array.isArray(out.tools) && out.tools.length && out.reasoning_effort === undefined) out.reasoning_effort = "none";
  }
  return out;
}

const TOOL_KEYS = ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"];

/** OpenAI shape, on prepareBody's copy: no tool keys, no tool/function messages, assistant messages without tool calls; a new messages array. */
function stripTools(out: Obj) {
  for (const k of TOOL_KEYS) delete out[k];
  if (!Array.isArray(out.messages)) return;
  out.messages = (out.messages as Obj[]).flatMap((m) => {
    if (m.role === "tool" || m.role === "function") return [];
    if (m.role !== "assistant" || (m.tool_calls === undefined && m.function_call === undefined)) return [m];
    const { tool_calls: _calls, function_call: _call, ...rest } = m;
    const c = rest.content;
    return (typeof c === "string" && c !== "") || (Array.isArray(c) && c.length) ? [rest] : [];
  });
}

function upstreamUrl(req: UpstreamRequest): string {
  const { kind, url } = req.resolved.provider;
  if (kind === "anthropic") return `${url ?? "https://api.anthropic.com"}/v1/messages${req.endpoint === "count_tokens" ? "/count_tokens" : ""}`;
  return `${url ?? "https://api.openai.com/v1"}/chat/completions`;
}

/** Outbound headers: the inbound credential is dropped here and never seen again. */
function upstreamHeaders(req: UpstreamRequest): Record<string, string> {
  const { kind, key } = req.resolved.provider;
  const h: Record<string, string> = { "content-type": req.headers["content-type"] ?? "application/json", accept: req.headers.accept ?? "*/*" };
  if (kind === "anthropic") {
    h["anthropic-version"] = req.headers["anthropic-version"] ?? "2023-06-01";
    if (req.headers["anthropic-beta"]) h["anthropic-beta"] = req.headers["anthropic-beta"];
    if (key) h["x-api-key"] = key;
  } else if (key) h.authorization = `Bearer ${key}`;
  return h;
}

/** Usage from an Anthropic `usage` object or an OpenAI one; fields absent stay as they were. */
function fillUsage(u: Usage, raw: Obj | undefined) {
  if (!raw) return;
  u.input = num(raw.input_tokens) ?? num(raw.prompt_tokens) ?? u.input;
  u.output = num(raw.output_tokens) ?? num(raw.completion_tokens) ?? u.output;
  u.cache_write = num(raw.cache_creation_input_tokens) ?? u.cache_write;
  u.cache_read = num(raw.cache_read_input_tokens) ?? num(raw.prompt_tokens_details?.cached_tokens) ?? u.cache_read;
}

/** Summary of a complete (non-stream shaped) body of either format. */
function summarize(body: Obj, kind: Format): ResponseSummary {
  if (kind === "anthropic") {
    const content: Obj[] = Array.isArray(body.content) ? body.content : [];
    return {
      text: content.filter((b) => b.type === "text").map((b) => b.text ?? "").join(""),
      toolCalls: content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, arguments: b.input })),
      stopReason: typeof body.stop_reason === "string" ? body.stop_reason : null,
    };
  }
  const choice: Obj = body.choices?.[0] ?? {};
  const msg: Obj = choice.message ?? {};
  return {
    text: typeof msg.content === "string" ? msg.content : "",
    toolCalls: (msg.tool_calls ?? []).map((t: Obj) => ({ id: t.id, name: t.function?.name, arguments: parseArgs(t.function?.arguments ?? "") })),
    stopReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

/** Assembles a stream into the non-stream body shape. `done` is true once the terminal frame was seen. */
function assembler(kind: Format) {
  const usage = nullUsage();
  let done = false;
  let cost: number | null = null;
  let provider: string | null = null;
  if (kind === "anthropic") {
    const body: Obj = { content: [] };
    const partial: string[] = [];
    return {
      usage, body, get done() { return done; }, get cost() { return cost; }, get provider() { return provider; },
      feed(ev: Obj | "[DONE]") {
        if (ev === "[DONE]") return;
        switch (ev.type) {
          case "message_start":
            Object.assign(body, ev.message, { content: [] });
            fillUsage(usage, ev.message?.usage);
            if (typeof ev.message?.provider === "string") provider = ev.message.provider; // OpenRouter puts it here only (D5 capture)
            break;
          case "content_block_start": body.content[ev.index] = { ...ev.content_block }; partial[ev.index] = ""; break;
          case "content_block_delta":
            if (ev.delta?.type === "text_delta") body.content[ev.index].text += ev.delta.text;
            else if (ev.delta?.type === "input_json_delta") partial[ev.index] += ev.delta.partial_json;
            break;
          case "content_block_stop": if (body.content[ev.index]?.type === "tool_use" && partial[ev.index]) body.content[ev.index].input = parseArgs(partial[ev.index]); break;
          case "message_delta": Object.assign(body, ev.delta); Object.assign((body.usage ??= {}), ev.usage); fillUsage(usage, ev.usage); cost = num(ev.usage?.cost) ?? cost; break;
          case "message_stop": done = true; break;
        }
      },
    };
  }
  const message: Obj = { role: "assistant", content: null };
  const body: Obj = { object: "chat.completion", choices: [{ index: 0, message, finish_reason: null }] };
  return {
    usage, body, get done() { return done; }, get cost() { return cost; }, get provider() { return provider; },
    feed(ev: Obj | "[DONE]") {
      if (ev === "[DONE]") { done = true; return; }
      const { choices, usage: u, ...rest } = ev;
      Object.assign(body, rest, { object: "chat.completion" });
      if (typeof rest.provider === "string") provider = rest.provider;
      if (u) { fillUsage(usage, u); cost = num(u.cost) ?? cost; body.usage = u; }
      const delta: Obj = choices?.[0]?.delta ?? {};
      if (typeof delta.content === "string") message.content = (message.content ?? "") + delta.content;
      for (const t of delta.tool_calls ?? []) {
        const calls: Obj[] = (message.tool_calls ??= []);
        const cur = (calls[t.index] ??= { id: t.id, type: "function", function: { name: "", arguments: "" } });
        if (t.id) cur.id = t.id;
        if (t.function?.name) cur.function.name = t.function.name;
        cur.function.arguments += t.function?.arguments ?? "";
      }
      if (choices?.[0]?.finish_reason) body.choices[0].finish_reason = choices[0].finish_reason;
    },
  };
}

/**
 * One upstream call for `req.resolved`, the response streamed to `sink`. With `req.fallback`, a first attempt that fails before its first byte
 * (reasonOf ≠ null, client not aborted) is drained and the same path runs once more for the fallback; the client is headed only after that decision.
 */
export async function forward(req: UpstreamRequest, sink: Sink): Promise<Captured> {
  const t0 = Date.now();
  const first = await attempt(req, sink, t0, req.fallback !== undefined);
  if ("reason" in first) {
    req.onAttempt?.(first);
    const cap = (await attempt({ ...req, resolved: req.fallback! }, sink, t0, false)) as Captured;
    cap.attempts = [first];
    // M7 review: the fallback model's own fallback-class failure cools it too; it stays the request's error and is never a third call
    const code = cap.error?.code;
    const reason = code === "upstream.unreachable" ? "unreachable" : code === "client.aborted" ? null : reasonOf(cap.status, false);
    if (reason) req.onAttempt?.({ model: req.fallback!.model, provider: req.fallback!.providerName, reason, status: reason === "unreachable" ? null : cap.status, retryAfter: cap.retryAfter, ms: Date.now() - t0 });
    return cap;
  }
  return first;
}

/** The call for `req.resolved`; with `mayFallBack`, a fallback-class failure returns the Attempt instead of answering the client. */
async function attempt(req: UpstreamRequest, sink: Sink, t0: number, mayFallBack: boolean): Promise<Captured | Attempt> {
  const kind = req.resolved.provider.kind;
  const stream = req.body.stream === true;
  const translated = translating(req);
  const clientModel = req.body.model as string;
  const cap: Captured = {
    status: 0, stream, summary: { text: "", toolCalls: [], stopReason: null }, usage: nullUsage(), costUsd: null,
    servedModel: req.resolved.model, servedProvider: req.resolved.providerName, attempts: [], retryAfter: null, firstByteMs: null, responseBody: null, error: null, parseFault: null,
    translated, droppedFields: [],
  };
  const failed = (status: number | null, retryAfter: string | null): Attempt =>
    ({ model: req.resolved.model, provider: req.resolved.providerName, reason: reasonOf(status, status === null)!, status, retryAfter, ms: Date.now() - t0 });
  let headed = false;
  const head = (status: number, headers: Record<string, string>) => { headed = true; sink.writeHead(status, headers); };
  const fault = () => { cap.parseFault ??= { code: "commons.parse_failed", owner: "commons", retry: "never" }; };
  const aborted = (): TypedError | null => (req.signal.aborted ? { code: "client.aborted", owner: "client", retry: "never" } : null);
  // a stream that sends no headers in time is a hung provider: abort it as unreachable, so the fallback runs. Not for non-stream calls,
  // whose headers wait for the whole answer (a long reasoning reply is legitimately slow).
  const hung = new AbortController();
  const timer = stream ? setTimeout(() => hung.abort(), req.headersTimeoutMs ?? HEADERS_TIMEOUT_MS) : undefined;
  try {
    const res = await fetch(upstreamUrl(req), { method: "POST", headers: upstreamHeaders(req), body: JSON.stringify(prepareBody(req, cap.droppedFields)), signal: AbortSignal.any([req.signal, hung.signal]) })
      .finally(() => clearTimeout(timer));
    cap.status = res.status;
    cap.retryAfter = res.headers.get("retry-after");
    if (mayFallBack && reasonOf(res.status, false) && !aborted()) {
      res.body?.cancel().catch(() => undefined); // the failed body is dropped, never sent; not awaited, so a body that never ends cannot hold the fallback
      return failed(res.status, res.headers.get("retry-after"));
    }
    const outHeaders: Record<string, string> = {};
    for (const name of ["content-type", "retry-after", "request-id", "x-request-id"]) { const v = res.headers.get(name); if (v) outHeaders[name] = v; }
    const isSse = stream && res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream");
    cap.stream = isSse; // "received as a stream"
    if (!translated || isSse) head(res.status, outHeaders); // a translated JSON answer is headed once its body is known
    // passthrough: every byte goes to the sink first, the same bytes are then parsed; translated: the client gets translated bytes below
    const tapped = (res.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, ctrl) { cap.firstByteMs ??= Date.now() - t0; if (!translated) sink.write(chunk); ctrl.enqueue(chunk); } }),
    );
    if (isSse) {
      const a = assembler(kind);
      const out = translated ? anthropicStream(clientModel, cap.droppedFields) : null;
      try {
        for await (const ev of sseEvents(tapped)) {
          // a frame the assembler cannot take is a Commons fault, never a reason to stop draining the client's bytes
          let data: Obj | "[DONE]";
          try { data = ev.data === "[DONE]" ? "[DONE]" : JSON.parse(ev.data); } catch { fault(); continue; }
          // separate guards: a translator throw must not cost the assembler the event (and the row its usage)
          if (out) try { for (const f of out.feed(data)) sink.write(Buffer.from(f)); } catch { fault(); } // written before the next upstream event is read
          try { a.feed(data); } catch { fault(); }
        }
      } catch (e) {
        if (!aborted()) cap.error = { code: "upstream.stream_closed", owner: "provider", retry: "unknown" };
      }
      cap.responseBody = a.body;
      cap.summary = summarize(a.body, kind);
      cap.usage = a.usage;
      cap.costUsd = a.cost;
      if (a.provider) cap.servedProvider = a.provider;
      if (!a.done && !cap.error) cap.error = aborted() ?? { code: "upstream.stream_closed", owner: "provider", retry: "unknown" };
    } else {
      const parts: Uint8Array[] = [];
      for await (const c of tapped) parts.push(c);
      const text = Buffer.concat(parts).toString();
      try { cap.responseBody = JSON.parse(text); } catch { cap.responseBody = text; }
      if (translated) {
        const json = cap.responseBody !== null && typeof cap.responseBody === "object" && !Array.isArray(cap.responseBody);
        const built = !res.ok ? toAnthropicError(res.status, text) : json ? JSON.stringify(toAnthropicMessage(cap.responseBody as Obj, clientModel, cap.droppedFields)) : null;
        head(res.status, built === null ? outHeaders : { ...outHeaders, "content-type": "application/json" });
        sink.write(Buffer.from(built ?? text));
      }
      if (!res.ok) {
        cap.error = { code: `upstream.http_${res.status}`, owner: "provider", retry: res.status === 429 || res.status >= 500 ? "backoff" : "never", status: res.status };
      } else if (req.endpoint !== "count_tokens" && cap.responseBody && typeof cap.responseBody === "object") {
        const body = cap.responseBody as Obj;
        cap.summary = summarize(body, kind);
        fillUsage(cap.usage, body.usage);
        cap.costUsd = num(body.usage?.cost);
        if (typeof body.provider === "string") cap.servedProvider = body.provider;
      }
    }
  } catch (e) {
    if (mayFallBack && cap.status === 0 && !aborted()) return failed(null, null); // the fetch itself threw: nothing was headed
    const message = hung.signal.aborted ? `no response headers within ${(req.headersTimeoutMs ?? HEADERS_TIMEOUT_MS) / 1000} s` : e instanceof Error ? e.message : String(e);
    cap.error = aborted() ?? { code: "upstream.unreachable", owner: "provider", retry: "backoff", message };
    if (!headed && !aborted()) {
      if (cap.status === 0) cap.status = 502;
      head(502, { "content-type": "application/json" });
      sink.write(Buffer.from(JSON.stringify({ type: "error", error: { type: cap.error.code, message: cap.error.message } })));
    }
  }
  // usage and cost already seen stay: the provider bills the input of a stream that was cut (message_start carries it)
  if (cap.error?.code === "client.aborted" || cap.error?.code === "upstream.stream_closed") cap.summary.stopReason = "aborted";
  sink.end();
  return cap;
}
