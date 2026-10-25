import type { Resolved } from "./catalog.ts";

export type FallbackReason = "rate_limited" | "unavailable" | "unreachable" | "cooldown";
/** One attempt that did not answer: failed upstream before its first byte, or skipped by the server because its model was cool. */
export type Attempt = { model: string; provider: string; reason: FallbackReason; status: number | null; retryAfter: string | null; ms: number };

export const COOLDOWN_DEFAULT_S = 5;
export const COOLDOWN_MAX_S = 60;

/** Seconds from a Retry-After header: an integer, or an HTTP date relative to `now`; anything else, or a past date, is the default; capped. */
function retrySeconds(retryAfter: string | null, now: number): number {
  let s = COOLDOWN_DEFAULT_S;
  if (retryAfter !== null) {
    const t = retryAfter.trim();
    if (/^\d+$/.test(t)) s = Number(t);
    else {
      const date = Date.parse(t);
      if (!Number.isNaN(date) && date > now) s = (date - now) / 1000;
    }
  }
  return Math.min(s, COOLDOWN_MAX_S);
}

/** Process-local: a model is cool from a fallback-class failure until `Retry-After` (capped at 60 s, default 5 s) has passed; a restart forgets. */
export class Cooldowns {
  private readonly until = new Map<string, number>();

  /** Cools `model` and returns when it is warm again (ms since the epoch). */
  coolDown(model: string, retryAfter: string | null, now = Date.now()): number {
    const t = now + retrySeconds(retryAfter, now) * 1000;
    this.until.set(model, t);
    return t;
  }

  isCool(model: string, now = Date.now()): boolean {
    const t = this.until.get(model);
    if (t === undefined) return false;
    if (t > now) return true;
    this.until.delete(model);
    return false;
  }
}

/** The fallback class of a first attempt: 429, 5xx or a fetch that threw; a 4xx, a 200 and a mid-stream close are not. */
export function reasonOf(status: number | null, unreachable: boolean): FallbackReason | null {
  if (unreachable) return "unreachable";
  if (status === 429) return "rate_limited";
  if (status !== null && status >= 500) return "unavailable";
  return null;
}

/** The first candidate that is not the failed model and not cool, in catalog order. */
export function pickFallback(all: Resolved[], failed: string, cool: Cooldowns, now = Date.now()): Resolved | undefined {
  return all.find((r) => r.model !== failed && !cool.isCool(r.model, now));
}
