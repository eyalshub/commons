import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Config, Price } from "./config.ts";
import type { EventInput } from "./events.ts";

/** One model of a provider's published list; `price` in USD per million tokens, a field absent when the provider gives none. */
export type DiscoveredModel = { id: string; price: Price; context: number | null; tools: boolean; vision?: boolean }; // vision: takes image input
export const FETCH_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // setInterval treats a larger delay as 1 ms

type Obj = Record<string, unknown>;
const PRICE_FIELDS = [["prompt", "in"], ["completion", "out"], ["input_cache_read", "cache_read"], ["input_cache_write", "cache_write"]] as const;

/** OpenRouter's per-token price string → USD per million, rounded so "0.0000001875" is 0.1875; a negative or non-numeric string → undefined. */
const perMillion = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Number((n * 1e6).toPrecision(12)) : undefined;
};

/** `GET /models` of OpenRouter → text-output models; throws when the body has no `data` array. */
export function parseOpenRouter(json: unknown): DiscoveredModel[] {
  const data = (json as Obj | null)?.data;
  if (!Array.isArray(data)) throw new Error("no data array in the model list");
  const out: DiscoveredModel[] = [];
  for (const m of data as Obj[]) {
    if (typeof m?.id !== "string" || !m.id) continue;
    const arch = m.architecture as Obj | undefined;
    const modalities = arch?.output_modalities;
    if (Array.isArray(modalities) && !modalities.includes("text")) continue;
    const inputs = arch?.input_modalities;
    const pricing = (m.pricing ?? {}) as Obj;
    const price: Price = {};
    for (const [from, to] of PRICE_FIELDS) {
      const v = perMillion(pricing[from]);
      if (v !== undefined) price[to] = v;
    }
    if (m.id.endsWith(":free")) Object.assign(price, { in: 0, out: 0 });
    const params = m.supported_parameters;
    out.push({
      id: m.id,
      price,
      context: typeof m.context_length === "number" ? m.context_length : null,
      tools: Array.isArray(params) && params.includes("tools"),
      ...(Array.isArray(inputs) && inputs.includes("image") ? { vision: true } : {}),
    });
  }
  return out;
}

/** `<data_dir>/models/<provider>.json`; a name outside [a-z0-9_-] never reaches a path. */
export function cachePath(dataDir: string, provider: string): string {
  if (!/^[a-z0-9_-]+$/i.test(provider)) throw new Error(`provider name ${JSON.stringify(provider)} cannot name a cache file`);
  return join(dataDir, "models", `${provider}.json`);
}

const cacheSchema = z.object({
  fetched_at: z.string(),
  models: z.array(
    z.object({
      id: z.string(),
      price: z.object({ in: z.number(), out: z.number(), cache_read: z.number(), cache_write: z.number() }).partial(),
      context: z.number().nullable(),
      tools: z.boolean(),
      vision: z.boolean().optional(), // absent in caches written before it: read as no image input until the next refresh
    }),
  ),
});

/** The cached list, or null when the file is missing, not JSON or not the cache shape. */
export function readCache(dataDir: string, provider: string): { fetchedAt: string; models: DiscoveredModel[] } | null {
  const path = cachePath(dataDir, provider);
  try {
    const c = cacheSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return { fetchedAt: c.fetched_at, models: c.models };
  } catch {
    return null;
  }
}

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Each provider with `discover: true`: its model list in memory, from the cache file at `load()` and from the network
 * on `refresh()`. Never throws and never blocks a caller: failures are `discovery` events, the previous list stays.
 */
export class Discovery {
  private readonly config: Config;
  private readonly fetch: typeof fetch;
  private readonly event: (e: EventInput) => void;
  private readonly now: () => number;
  private readonly lists = new Map<string, DiscoveredModel[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly inflight = new Set<AbortController>(); // fetches stop() aborts; a result whose controller left the set is dropped

  constructor(config: Config, deps: { fetch?: typeof fetch; event?: (e: EventInput) => void; now?: () => number } = {}) {
    this.config = config;
    this.fetch = deps.fetch ?? fetch;
    this.event = deps.event ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  private discovering(): string[] {
    return Object.entries(this.config.providers).filter(([, p]) => p.discover).map(([name]) => name);
  }

  /** Sync: every discovering provider's cache into memory; never fetches. A file that exists but does not read → cache_ignored. */
  load(): void {
    for (const provider of this.discovering()) {
      let path: string;
      try {
        path = cachePath(this.config.data_dir, provider);
      } catch (e) {
        this.event({ kind: "discovery", code: "discovery.cache_ignored", json: { provider, reason: reasonOf(e) } });
        continue;
      }
      const cached = readCache(this.config.data_dir, provider);
      if (cached) this.lists.set(provider, cached.models);
      else if (existsSync(path)) this.event({ kind: "discovery", code: "discovery.cache_ignored", json: { provider, reason: "not a readable cache file" } });
    }
  }

  /** Fetches each discovering provider now (not awaited) and every `discovery.refresh_hours`; the timer never holds the process open. */
  start(): void {
    this.stop();
    const all = () => {
      for (const p of this.discovering()) void this.refresh(p);
    };
    all();
    this.timer = setInterval(all, Math.min(this.config.discovery.refresh_hours * 3600_000, MAX_TIMER_MS));
    this.timer.unref();
  }

  /** Ends the timer and aborts every fetch in flight: a late result emits nothing and writes no cache. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const a of this.inflight) a.abort(new Error("discovery stopped"));
    this.inflight.clear();
  }

  /** One fetch of `<url>/models`, no key sent; resolves (never rejects) within FETCH_TIMEOUT_MS. */
  async refresh(provider: string): Promise<void> {
    const p = this.config.providers[provider];
    if (!p?.discover) return;
    const failed = (reason: string): void => void this.event({ kind: "discovery", code: "discovery.failed", json: { provider, reason } });
    let models: DiscoveredModel[];
    const abort = new AbortController();
    this.inflight.add(abort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!p.url) throw new Error("provider has no url");
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`no answer within ${FETCH_TIMEOUT_MS} ms`);
          abort.abort(e);
          reject(e);
        }, FETCH_TIMEOUT_MS);
        timer.unref(); // a hanging fetch never holds the process open on close
        abort.signal.addEventListener("abort", () => reject(abort.signal.reason)); // stop() ends the race at once
      });
      // the race also covers a fetch that ignores the signal, and the body read
      models = await Promise.race([
        (async () => {
          const res = await this.fetch(`${p.url!.replace(/\/+$/, "")}/models`, { method: "GET", headers: { accept: "application/json" }, signal: abort.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          let json: unknown;
          try {
            json = await res.json();
          } catch (e) {
            throw new Error(`invalid JSON: ${reasonOf(e)}`);
          }
          return parseOpenRouter(json);
        })(),
        timeout,
      ]);
    } catch (e) {
      if (!this.inflight.delete(abort)) return; // stopped meanwhile
      return failed(reasonOf(e));
    } finally {
      clearTimeout(timer);
    }
    if (!this.inflight.delete(abort)) return;
    this.lists.set(provider, models);
    try {
      const path = cachePath(this.config.data_dir, provider);
      mkdirSync(join(this.config.data_dir, "models"), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify({ fetched_at: new Date(this.now()).toISOString(), models }));
      renameSync(`${path}.tmp`, path);
    } catch (e) {
      return failed(`cache write: ${reasonOf(e)}`);
    }
    this.event({ kind: "discovery", code: "discovery.ok", json: { provider, count: models.length } });
  }

  /** [] when the provider has no list (not discovering, offline with no cache). */
  models(provider: string): DiscoveredModel[] {
    return this.lists.get(provider) ?? [];
  }

  find(provider: string, id: string): DiscoveredModel | undefined {
    return this.models(provider).find((m) => m.id === id);
  }
}
