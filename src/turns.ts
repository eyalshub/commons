import { createHash, randomBytes } from "node:crypto";
import type { Format } from "./catalog.ts";
import { UI_TASK_PATTERNS } from "./profiles.ts";
import type { RecordStore } from "./record.ts";

/** The person's newest message (`latestUserMessage`), null when none. Absent only on a delta not built by `deltaOf` (tests): its user_text opens a turn, as before schema 7. */
type WithUser = { user?: LatestUser | null };
export type Delta =
  | ({ kind: "user_text"; text: string } & WithUser)
  | ({
      kind: "tool_results";
      results: {
        id: string;
        content: string;
        approxTokens: number;
        chars: number;
        error: 0 | 1 | null;
      }[];
    } & WithUser) // error: Anthropic is_error; OpenAI by text (textError); null only on rows recorded before M10.6
  | { kind: "side_call" } // no tools in the request; in chat mode a side model or a task prompt
  | ({ kind: "continue" } & WithUser); // assistant prefill or empty
export type ResponseSummary = {
  text: string;
  toolCalls: { id: string; name: string; arguments: unknown }[];
  stopReason: string | null;
};

type Block = {
  type?: string;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: unknown;
};
type Message = { role?: string; content?: unknown; tool_call_id?: string };

/** Text blocks of a message content, joined by newlines. A string is one block. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/** The person's own text: text blocks minus client scaffolding (`<system-reminder>…</system-reminder>`); "" if none. */
export function personText(content: unknown): string {
  return textOf(content)
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "")
    .trim();
}

/** The key of the turn a user message opens: sha256 hex of its person text. */
export function turnKey(personTextOfMessage: string): string {
  return createHash("sha256").update(personTextOfMessage).digest("hex");
}

export type LatestUser = { index: number; text: string; key: string };

/** The person's newest message: walking back, the first `role: user` message with person text (skips system, tool, assistant and tool_result-only messages). */
export function latestUserMessage(
  messages: unknown[],
  _format: Format,
): LatestUser | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Message | null;
    if (m?.role !== "user") continue;
    const text = personText(m.content);
    if (text) return { index: i, text, key: turnKey(text) };
  }
  return null;
}

/**
 * M10.6 Task 7b: OpenAI tool results carry no error flag, so the text decides (approximate): it starts with "error" (any case), or it is a JSON
 * object whose top-level `error` is set (not null, false or ""). Never throws.
 */
export function textError(text: string): 0 | 1 {
  const t = text.trim();
  if (/^error/i.test(t)) return 1;
  if (!t.startsWith("{")) return 0;
  try {
    const v = JSON.parse(t) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return 0;
    const e = (v as { error?: unknown }).error;
    return e === undefined || e === null || e === false || e === "" ? 0 : 1;
  } catch {
    return 0;
  }
}

const toolResult = (id: string, content: unknown, error: 0 | 1 | null) => {
  const text = textOf(content);
  return {
    id,
    content: text,
    approxTokens: Math.ceil(text.length / 4),
    chars: text.length,
    error,
  };
};

/**
 * What this request adds since the previous one of its conversation (spec §9 step 7).
 * `chat` (a chat-mode profile, M6 §6.3): a side call only for a side model or a UI's task prompt (`UI_TASK_PATTERNS`); otherwise classified as a tool-carrying request.
 */
export function deltaOf(
  body: Record<string, unknown>,
  format: Format,
  chat?: { model: string; sideModels: string[] },
): Delta {
  if (
    chat
      ? chat.sideModels.includes(chat.model)
      : !Array.isArray(body.tools) || body.tools.length === 0
  )
    return { kind: "side_call" };
  const messages = (
    Array.isArray(body.messages) ? body.messages : []
  ) as Message[];
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role === "system") end--; // Claude Code's trailing environment block
  const last = messages[end - 1];
  if (
    chat &&
    last?.role === "user" &&
    Object.values(UI_TASK_PATTERNS)
      .flat()
      .some((re) => re.test(personText(last.content)))
  )
    return { kind: "side_call" };
  const user = latestUserMessage(messages, format);
  if (!last) return { kind: "continue", user };
  if (format === "openai" && last.role === "tool") {
    let start = end;
    while (start > 0 && messages[start - 1]!.role === "tool") start--;
    return {
      kind: "tool_results",
      results: messages
        .slice(start, end)
        .map((m) =>
          toolResult(
            m.tool_call_id ?? "",
            m.content,
            textError(textOf(m.content)),
          ),
        ),
      user,
    };
  }
  if (last.role !== "user") return { kind: "continue", user };
  const text = personText(last.content);
  if (text) return { kind: "user_text", text, user };
  const results = (Array.isArray(last.content) ? (last.content as Block[]) : [])
    .filter((b) => b.type === "tool_result")
    .map((b) =>
      toolResult(b.tool_use_id ?? "", b.content, b.is_error === true ? 1 : 0),
    );
  return results.length
    ? { kind: "tool_results", results, user }
    : { kind: "continue", user };
}

const KEEPS_OPEN = new Set(["tool_use", "tool_calls"]);

export class TurnTracker {
  private readonly store: RecordStore;
  constructor(store: RecordStore) {
    this.store = store;
  }

  /** Opens, continues or closes the conversation's turn for one recorded request, and joins tool results to their calls. */
  apply(
    conversationId: string,
    requestId: string,
    seq: number,
    delta: Delta,
    response: ResponseSummary | null,
  ): { turnId: string | null } {
    const { db } = this.store;
    let turnId: string | null = null;
    db.exec("begin");
    try {
      if (delta.kind !== "side_call") {
        const open = db
          .prepare(
            "select id from turns where conversation_id = ? and status = 'open'",
          )
          .get(conversationId) as { id: string } | undefined;
        turnId = open?.id ?? null;
        // the person's message: deltaOf's pair; a delta without one (not built by deltaOf) opens on user_text with no pair, as before schema 7
        const user =
          delta.user === undefined
            ? delta.kind === "user_text"
              ? { index: null, text: delta.text, key: null }
              : null
            : delta.user;
        if (user && response) {
          // the open turn, if any, is the most recent one: same pair → continue it, or join a closed turn (a regenerate, a retry)
          // opening a turn abandons the open one, so the open turn is always the newest row: comparing the most recent turn covers the plan's "open, then most recent"
          const recent = db
            .prepare(
              "select id, turn_key, user_index from turns where conversation_id = ? order by idx desc limit 1",
            )
            .get(conversationId) as
            | { id: string; turn_key: string | null; user_index: number | null }
            | undefined;
          if (
            recent &&
            user.key !== null &&
            recent.turn_key === user.key &&
            recent.user_index === user.index
          )
            turnId = recent.id;
          else {
            if (open)
              db.prepare(
                "update turns set status = 'abandoned' where id = ?",
              ).run(open.id);
            turnId = `tn_${randomBytes(8).toString("hex")}`;
            const { turn_count: idx } = db
              .prepare(
                "update conversations set turn_count = turn_count + 1 where id = ? returning turn_count",
              )
              .get(conversationId) as { turn_count: number };
            db.prepare(
              "insert into turns(id, conversation_id, idx, started_seq, prompt_text, status, turn_key, user_index) values (?, ?, ?, ?, ?, 'open', ?, ?)",
            ).run(
              turnId,
              conversationId,
              idx,
              seq,
              this.store.mask(user.text),
              user.key,
              user.index,
            );
          }
        }
        if (delta.kind === "tool_results") {
          const join = db.prepare(
            `update tool_calls set result_request_id = ?, result_text = ?, result_chars = ?, result_error = ? where tool_use_id = ? and result_request_id is null
             and request_id in (select id from requests where conversation_id = ?)`,
          );
          for (const r of delta.results) {
            const text = this.store.mask(r.content); // mask first, then measure and cut
            join.run(
              requestId,
              text.slice(0, 300),
              text.length,
              r.error ?? null,
              r.id,
              conversationId,
            );
          }
        }
        if (response) {
          const call = db.prepare(
            "insert or replace into tool_calls(request_id, tool_use_id, name, arguments_json) values (?, ?, ?, ?)",
          );
          for (const c of response.toolCalls)
            call.run(
              requestId,
              c.id,
              c.name,
              this.store.mask(JSON.stringify(c.arguments) ?? "null"),
            );
          if (
            turnId &&
            response.stopReason !== null &&
            !KEEPS_OPEN.has(response.stopReason)
          ) {
            db.prepare(
              "update turns set status = 'completed', ended_seq = ? where id = ?",
            ).run(seq, turnId);
          }
        }
      }
      this.store.updateTurn(requestId, turnId);
      db.exec("commit");
    } catch (e) {
      db.exec("rollback");
      throw e;
    }
    return { turnId };
  }
}
