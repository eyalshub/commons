import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Format } from "./catalog.ts";
import type { ClientProfile, Config } from "./config.ts";

export type Matched = { name: string; profile: ClientProfile };


const digest = (s: string) => createHash("sha256").update(s).digest();

/** The inbound token (x-api-key, else Authorization: Bearer) against every profile token, by sha256 and timingSafeEqual; null when none matches. */
export function matchProfile(config: Config, headers: IncomingHttpHeaders): Matched | null {
  const key = headers["x-api-key"];
  const token = typeof key === "string" && key ? key : /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "")?.[1];
  if (!token) return null;
  const sent = digest(token);
  let found: Matched | null = null;
  for (const [name, profile] of Object.entries(config.clients))
    if (profile.token && timingSafeEqual(sent, digest(profile.token)) && !found) found = { name, profile };
  return found;
}

/** Provider keys and profile tokens: the masker's own-secret list. */
export function ownSecrets(config: Config): string[] {
  return [...Object.values(config.providers).map((p) => p.key), ...Object.values(config.clients).map((c) => c.token)].filter((k): k is string => !!k);
}


/** Each UI's own memory block in a chat-mode system prompt (Stage 0, docs/notes/chat-clients.md); a match sets request_meta.ui_memory. */
export const UI_MEMORY_PATTERNS: Record<string, RegExp[]> = {
  openwebui: [/<memory_context>[\s\S]*?<\/memory_context>/],
  librechat: [], // none observed
};

/** True when the system prompt (OpenAI system/developer messages, or Anthropic `system`) holds any UI's memory block. */
export function uiMemory(body: Record<string, unknown>, format: Format): boolean {
  const system =
    format === "openai"
      ? ((body.messages as { role?: string; content?: unknown }[] | undefined) ?? []).filter((m) => m?.role === "system" || m?.role === "developer").map((m) => m.content)
      : body.system;
  const text = JSON.stringify(system ?? null);
  return Object.values(UI_MEMORY_PATTERNS).some((patterns) => patterns.some((re) => re.test(text)));
}
