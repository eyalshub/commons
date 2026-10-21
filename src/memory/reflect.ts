import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { MemoryKind } from "./store.ts";

export type Transcript = { text: string; fromTurn: number; toTurn: number; turns: number };

const CUT = 2000;
const HEAD = 4000;
const TAIL = 8000;

/** Anthropic content[] text blocks joined by "\n", else OpenAI choices[0].message.content; "" when neither or the JSON is unreadable. */
function replyText(responseJson: string): string {
  try {
    const r = JSON.parse(responseJson) as { content?: { type?: string; text?: unknown }[]; choices?: { message?: { content?: unknown } }[] } | null;
    if (Array.isArray(r?.content)) return r.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    const c = r?.choices?.[0]?.message?.content;
    return typeof c === "string" ? c : "";
  } catch {
    return "";
  }
}

/** The turns after `afterTurn`, from already-masked columns only, cut after masking (spec §10.5 step 2); null when there are none. */
export function buildTranscript(db: DatabaseSync, conversationId: string, afterTurn: number): Transcript | null {
  const turns = db.prepare("select id, idx, prompt_text from turns where conversation_id = ? and idx > ? order by idx").all(conversationId, afterTurn) as {
    id: string; idx: number; prompt_text: string | null;
  }[];
  if (!turns.length) return null;
  const requests = db.prepare("select id, response_json from requests where turn_id = ? and origin = 'client' order by seq");
  const tools = db.prepare("select name, result_text from tool_calls where request_id = ? order by rowid");
  const lines: string[] = [];
  for (const t of turns) {
    lines.push(`USER: ${(t.prompt_text ?? "").slice(0, CUT)}`);
    for (const r of requests.all(t.id) as { id: string; response_json: string | null }[]) {
      const text = r.response_json === null ? "" : replyText(r.response_json);
      if (text) lines.push(`ASSISTANT: ${text.slice(0, CUT)}`);
      for (const c of tools.all(r.id) as { name: string; result_text: string | null }[]) lines.push(`TOOL ${c.name}: ${c.result_text ?? ""}`);
    }
  }
  const whole = lines.join("\n");
  const text = whole.length > HEAD + TAIL ? `${whole.slice(0, HEAD)}\n…\n${whole.slice(-TAIL)}` : whole;
  return { text, fromTurn: turns[0]!.idx, toTurn: turns.at(-1)!.idx, turns: turns.length };
}

export type ReflectedMemory = { kind: MemoryKind; title: string; content: string; valid_from?: string };
export type Parsed = { ok: true; memories: ReflectedMemory[]; invalid: number } | { ok: false };

const realDate = (s: string) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const oneLine = z.string().transform((s) => s.trim().replace(/\s*[\r\n]+\s*/g, " "));
const Item = z.object({
  kind: z.enum(["fact", "preference", "procedure", "contact"]),
  title: oneLine.pipe(z.string().min(1).max(200)),
  content: oneLine.pipe(z.string().min(1).max(1000)),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate).nullish(),
});

/** The object from `start` to its matching "}", braces inside strings skipped; null when it never closes. */
function objectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** The `memories` value of a JSON object text, trailing commas outside strings removed; undefined when it does not parse. */
function memoriesOf(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    const clean = json.replace(/("(?:[^"\\]|\\.)*")|,\s*(?=[}\]])/g, (_, s: string | undefined) => s ?? "");
    return (JSON.parse(clean) as { memories?: unknown } | null)?.memories;
  } catch {
    return undefined;
  }
}

/** Tolerant reading of a reflection reply (spec §10.5 step 4): ok:false only when no `memories` array can be read at all. */
export function parseReflection(text: string, max: number): Parsed {
  // The object around each "memories" in turn, so other braces in the prose do not matter; first "{" to last "}" as the fallback.
  let items: unknown;
  for (let key = text.indexOf('"memories"'); key >= 0 && !Array.isArray(items); key = text.indexOf('"memories"', key + 1)) {
    const open = text.lastIndexOf("{", key);
    if (open >= 0) items = memoriesOf(objectAt(text, open));
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (!Array.isArray(items) && first >= 0 && last > first) items = memoriesOf(text.slice(first, last + 1));
  if (!Array.isArray(items)) return { ok: false };
  const memories: ReflectedMemory[] = [];
  let invalid = 0;
  for (const item of items) {
    const r = Item.safeParse(item);
    if (!r.success) invalid++;
    else if (memories.length < max) {
      const m: ReflectedMemory = { kind: r.data.kind, title: r.data.title, content: r.data.content };
      if (r.data.valid_from) m.valid_from = r.data.valid_from;
      memories.push(m);
    }
  }
  return { ok: true, memories, invalid };
}
