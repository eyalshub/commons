import { createHash } from "node:crypto";
import type { Format } from "./catalog.ts";

export type ClientName = "claude_code" | "codex" | "other" | "commons"; // commons: own calls (M2)
export type Identity = {
  conversationId: string; // "cv_" + first 22 base64url chars of sha256(sessionId ?? conversationKey)
  conversationKey: string; // hex sha256
  sessionId?: string;
  client: ClientName;
  clientVersion?: string;
  project?: string;
  // optional so Identity literals written before M6 still type-check; identify always sets it (Stage 2 adds "chat" and "chat_header")
  source?: "session_header" | "metadata" | "key";
  projectSource?: "header" | "cwd" | "none"; // Stage 2 adds "profile"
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

export function conversationKey(system: unknown, tools: unknown): string {
  if (typeof system === "string") system = [{ type: "text", text: system }];
  return sha256(canon(system) + "\x1f" + canon(tools)).digest("hex");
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

export function identify(headers: Headers, body: Record<string, unknown>, format: Format): Identity {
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
  return {
    conversationId: "cv_" + sha256(sessionId ?? key).digest("base64url").slice(0, 22),
    conversationKey: key,
    sessionId,
    client: ua?.[1] === "claude-cli" ? "claude_code" : ua?.[1] === "codex_exec" ? "codex" : "other",
    clientVersion: ua?.[2],
    project,
    source: fromHeader ? "session_header" : sessionId ? "metadata" : "key",
    projectSource: named ? "header" : project ? "cwd" : "none",
  };
}
