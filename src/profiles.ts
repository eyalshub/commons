import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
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

