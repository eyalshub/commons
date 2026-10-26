import { createHash } from "node:crypto";
import type { Format } from "./catalog.ts";
import type { Matched } from "./profiles.ts";
import { personText } from "./turns.ts";

export type ClientName = "claude_code" | "codex" | "other" | "commons"; // commons: own calls (M2)
export type Identity = {
  conversationId: string; // "cv_" + first 22 base64url chars of sha256(sessionId ?? conversationKey)
  conversationKey: string; // hex sha256
  sessionId?: string;
  client: ClientName;
  clientVersion?: string;
  project?: string;
  // optional so Identity literals written before M6 still type-check; identify always sets it
  source?: "session_header" | "metadata" | "key" | "chat" | "chat_header";
  projectSource?: "header" | "cwd" | "none" | "profile";
  firstTextHash?: string; // chat mode: sha256 hex of the masked first person text; set by the server, which holds the masker
};

type Headers = Record<string, string | string[] | undefined>;

/** Canonical JSON: keys sorted, `cache_control` dropped at every depth. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => k !== "cache_control").sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const sha256 = (s: string) => createHash("sha256").update(s);

/** The conversation id of a session id or key: "cv_" + the first 22 base64url characters of its sha256 (the SessionEnd hook derives it from `session_id` the same way, M7 §10). */
export function conversationIdOf(seed: string): string {
  return "cv_" + sha256(seed).digest("base64url").slice(0, 22);
}

export function conversationKey(system: unknown, tools: unknown): string {
  if (typeof system === "string") system = [{ type: "text", text: system }];
  return sha256(canon(system) + "\x1f" + canon(tools)).digest("hex");
}

/** A chat's key without a session id (M6 §6.2): sha256(canonical(system) 0x1f canonical(tools) 0x1f first person text). */
export function chatKey(system: unknown, tools: unknown, firstPersonText: string): string {
  if (typeof system === "string") system = [{ type: "text", text: system }];
  return sha256(canon(system) + "\x1f" + canon(tools) + "\x1f" + firstPersonText).digest("hex");
}

/** The person text of the first user message (text blocks only, scaffolding removed); "" when there is none. */
export function firstPersonText(body: Record<string, unknown>): string {
  const first = ((body.messages as { role?: string; content?: unknown }[] | undefined) ?? []).find((m) => m?.role === "user");
  return personText(first?.content);
}

/** A header's value, cut at 128; absent when missing or sent twice (an array, or node:http's ", "-joined form). */
function header(headers: Headers, name: string): string | undefined {
  const v = headers[name];
  return typeof v === "string" && v && !v.includes(",") ? v.slice(0, 128) : undefined;
}

/** All text in a system prompt: a string, a block with `text`, or an array of those, at any depth. */
function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).join("\n");
  return v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string" ? (v as { text: string }).text : "";
}

/** Session id inside `metadata.user_id`: the JSON form `{"session_id": …}` (Claude Code ≥ 2.1.302), else `session_<uuid>` (older). */
function sessionOf(userId: string): string | undefined {
  try {
    const id = (JSON.parse(userId) as { session_id?: unknown })?.session_id;
    if (typeof id === "string" && id) return id.slice(0, 128);
  } catch {}
  return /session_([0-9a-f-]{36})/i.exec(userId)?.[1];
}

export function identify(headers: Headers, body: Record<string, unknown>, format: Format, profile?: Matched | null): Identity {
  const system =
    format === "openai"
      ? ((body.messages as { role?: string; content?: unknown }[] | undefined) ?? [])
          .filter((m) => m?.role === "system" || m?.role === "developer")
          .map((m) => m.content)
      : body.system;
  const userId = (body.metadata as { user_id?: unknown } | undefined)?.user_id;
  const fromHeader = header(headers, "x-claude-code-session-id") ?? header(headers, "session-id");
  const sessionId = fromHeader ?? (format === "anthropic" && typeof userId === "string" ? sessionOf(userId) : undefined);
  const named = header(headers, "x-commons-project");
  const key = conversationKey(system, body.tools);
  const ua = /\b(claude-cli|codex_exec)\/([\w.+-]+)/.exec(String(headers["user-agent"] ?? ""));
  const cwd = /(?:Primary )?[Ww]orking directory: (.+)/.exec(textOf(system))?.[1];
  const project = named ?? cwd?.trim().split(/[\\/]/).filter(Boolean).at(-1);
  const client: ClientName = ua?.[1] === "claude-cli" ? "claude_code" : ua?.[1] === "codex_exec" ? "codex" : "other";
  if (profile?.profile.mode === "chat") {
    // a chat UI: its per-chat header, else the base headers, else the first person text; never metadata.user_id (LibreChat's user id)
    const { session_header: chatHeader, project: own } = profile.profile;
    const fromChat = chatHeader ? header(headers, chatHeader) : undefined;
    const chatSession = fromChat ?? fromHeader;
    const chatId = chatKey(system, body.tools, firstPersonText(body));
    return {
      conversationId: conversationIdOf(chatSession ?? chatId),
      conversationKey: chatId,
      sessionId: chatSession,
      client,
      clientVersion: ua?.[2],
      project: named ?? own,
      source: fromChat ? "chat_header" : fromHeader ? "session_header" : "chat",
      projectSource: named ? "header" : own ? "profile" : "none",
    };
  }
  return {
    conversationId: conversationIdOf(sessionId ?? key),
    conversationKey: key,
    sessionId,
    client,
    clientVersion: ua?.[2],
    project,
    source: fromHeader ? "session_header" : sessionId ? "metadata" : "key",
    projectSource: named ? "header" : project ? "cwd" : "none",
  };
}
