import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { Catalog, type Resolved } from "../src/catalog.ts";
import { ConfigError, loadConfig, type Config } from "../src/config.ts";
import { COOLDOWN_DEFAULT_S, COOLDOWN_MAX_S, Cooldowns, pickFallback, reasonOf } from "../src/fallback.ts";

const config: Config = {
  port: 4000,
  data_dir: "/tmp/commons",
  providers: {
    anthropic: { kind: "anthropic", key: "a" },
    openrouter: { kind: "openai", key: "o", url: "https://openrouter.ai/api/v1" },
  },
  models: [
    { name: "claude-sonnet-5", provider: "anthropic", tier: "balanced", price: { in: 2, out: 10 } },
    { name: "gpt-5", provider: "openrouter", tier: "balanced" },
    { name: "claude-opus-5", provider: "anthropic", tier: "balanced" },
    { name: "deepseek/deepseek-v4-flash", provider: "openrouter", tier: "fast" },
  ],
  aliases: { "commons-auto": { pick: "balanced" }, "commons-fixed": { model: "deepseek/deepseek-v4-flash" }, "commons-deep": { pick: "deep" } },
  defaults: { anthropic: "anthropic", openai: "openrouter" },
  memory: { enabled: true, quiet_minutes: 15, judge_model: "deepseek/deepseek-v4-flash", reflection_model: "deepseek/deepseek-v4-flash", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 },
  routing: { fallback: true },
  tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
};
const cat = new Catalog(config);
const T = Date.parse("2026-10-25T10:00:00Z");
const r = (model: string, kind: "anthropic" | "openai" = "anthropic"): Resolved => ({ requested: model, model, providerName: kind, provider: { kind }, source: "alias" });

test("coolDown: Retry-After 2 → 2 s; 120 → 60 s; an HTTP date 10 s ahead → ~10 s; a past date → 5 s; none → 5 s; isCool false after it", () => {
  const c = new Cooldowns();
  expect(COOLDOWN_DEFAULT_S).toBe(5);
  expect(COOLDOWN_MAX_S).toBe(60);
  expect(c.coolDown("a", "2", T)).toBe(T + 2_000);
  expect(c.coolDown("b", "120", T)).toBe(T + 60_000);
  const ahead = c.coolDown("c", new Date(T + 10_000).toUTCString(), T);
  expect(ahead).toBeGreaterThanOrEqual(T + 9_000);
  expect(ahead).toBeLessThanOrEqual(T + 10_000);
  expect(c.coolDown("d", new Date(T - 10_000).toUTCString(), T)).toBe(T + 5_000);
  expect(c.coolDown("e", null, T)).toBe(T + 5_000);
  expect(c.coolDown("f", "garbage", T)).toBe(T + 5_000);
  expect(c.isCool("a", T)).toBe(true);
  expect(c.isCool("a", T + 1_999)).toBe(true);
  expect(c.isCool("a", T + 2_000)).toBe(false);
  expect(c.isCool("never", T)).toBe(false);
});

test("reasonOf: 429 rate_limited, 500/502/503 unavailable, unreachable, 400/401/404/200 null", () => {
  expect(reasonOf(429, false)).toBe("rate_limited");
  for (const s of [500, 502, 503, 529]) expect(reasonOf(s, false)).toBe("unavailable");
  expect(reasonOf(null, true)).toBe("unreachable");
  expect(reasonOf(0, true)).toBe("unreachable");
  for (const s of [400, 401, 404, 200, null]) expect(reasonOf(s, false)).toBeNull();
});

test("pickFallback skips the failed model and cool ones in catalog order; undefined when none is left", () => {
  const c = new Cooldowns();
  const all = [r("a"), r("b"), r("c")];
  expect(pickFallback(all, "a", c, T)?.model).toBe("b");
  c.coolDown("b", "2", T);
  expect(pickFallback(all, "a", c, T)?.model).toBe("c");
  expect(pickFallback(all, "a", c, T + 2_000)?.model).toBe("b");
  c.coolDown("b", "2", T); // the warm check at T + 2 s forgot b
  c.coolDown("c", "2", T);
  expect(pickFallback(all, "a", c, T)).toBeUndefined();
  expect(pickFallback([r("a")], "a", c, T)).toBeUndefined();
  expect(pickFallback([], "a", c, T)).toBeUndefined();
});

test("catalog.aliasPick: commons-auto (pick balanced) → balanced; an alias with model: → undefined; a catalog name → undefined", () => {
  expect(cat.aliasPick("commons-auto")).toBe("balanced");
  expect(cat.aliasPick("commons-deep")).toBe("deep");
  expect(cat.aliasPick("commons-fixed")).toBeUndefined();
  expect(cat.aliasPick("claude-sonnet-5")).toBeUndefined();
  expect(cat.aliasPick("claude-unlisted")).toBeUndefined();
});

test("catalog.ofTier for an openai client leaves out anthropic-kind models; with kind 'anthropic' it leaves out openai-kind ones", () => {
  const names = (list: Resolved[]) => list.map((x) => x.model);
  expect(names(cat.ofTier("balanced", "anthropic"))).toEqual(["claude-sonnet-5", "gpt-5", "claude-opus-5"]);
  expect(names(cat.ofTier("balanced", "openai"))).toEqual(["gpt-5"]);
  expect(names(cat.ofTier("balanced", "anthropic", "anthropic"))).toEqual(["claude-sonnet-5", "claude-opus-5"]);
  expect(names(cat.ofTier("balanced", "anthropic", "openai"))).toEqual(["gpt-5"]);
  expect(cat.ofTier("deep", "anthropic")).toEqual([]);
  const [first] = cat.ofTier("balanced", "anthropic");
  expect(first).toMatchObject({ model: "claude-sonnet-5", providerName: "anthropic", source: "alias", entry: config.models[0] });
  expect(first!.provider).toBe(config.providers.anthropic);
});

test("config: routing.fallback defaults to true; false accepted; a string is a ConfigError", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-fallback-"));
  let n = 0;
  const write = (text: string) => {
    const file = join(dir, `c${n++}.yaml`);
    writeFileSync(file, text);
    return file;
  };
  const base = "providers: { anthropic: { kind: anthropic, key: $A } }\nmodels: [{ name: m, provider: anthropic, tier: fast }]\n";
  expect(loadConfig(write(base), { A: "k" }).routing).toMatchObject({ fallback: true, smart: true, classifier: "deepseek/deepseek-v4-flash", classifier_timeout_ms: 6000, classifier_max_chars: 4000, daily_cap_usd: null, min_confidence: 0.7, signals: true, explore: 0.2, explore_max_ratio: 5 });
  expect(loadConfig(write(`${base}routing: { fallback: false }\n`), { A: "k" }).routing).toMatchObject({ fallback: false });
  expect(() => loadConfig(write(`${base}routing: { fallback: "yes" }\n`), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(`${base}routing: { fallback: "yes" }\n`), { A: "k" })).toThrow(/^routing\.fallback: /);
});
