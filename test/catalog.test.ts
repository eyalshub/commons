import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { Catalog, CatalogError, type DiscoveredSource, type Format, type Resolved } from "../src/catalog.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import { parseOpenRouter, type DiscoveredModel } from "../src/discovery.ts";

const config: Config = {
  port: 4000,
  data_dir: "/tmp/commons",
  providers: {
    anthropic: { kind: "anthropic", key: "a" },
    openrouter: { kind: "openai", key: "o", url: "https://openrouter.ai/api/v1" },
  },
  models: [
    { name: "claude-sonnet-5", provider: "anthropic", tier: "balanced", price: { in: 2, out: 10 } },
    { name: "claude-opus-5", provider: "anthropic", tier: "balanced" },
    { name: "deepseek/deepseek-v4-flash", provider: "openrouter", tier: "fast" },
  ],
  aliases: {
    "commons-auto": { pick: "balanced" },
    "commons-fixed": { model: "deepseek/deepseek-v4-flash" },
    "commons-deep": { pick: "deep" },
    "commons-ghost": { model: "nope" },
  },
  defaults: { anthropic: "anthropic", openai: "openrouter" },
  memory: { enabled: true, quiet_minutes: 15, judge_model: "deepseek/deepseek-v4-flash", reflection_model: "deepseek/deepseek-v4-flash", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 }, routing: { fallback: true }, tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
};
const cat = new Catalog(config);

test("a catalog name resolves to its provider", () => {
  const r = cat.resolve("claude-sonnet-5", "anthropic");
  expect(r).toMatchObject({ requested: "claude-sonnet-5", model: "claude-sonnet-5", providerName: "anthropic", source: "catalog" });
  expect(r.provider).toBe(config.providers.anthropic);
  expect(r.entry).toBe(config.models[0]);
});

test("an alias with pick takes the first model of that tier", () => {
  const r = cat.resolve("commons-auto", "anthropic");
  expect(r).toMatchObject({ requested: "commons-auto", model: "claude-sonnet-5", providerName: "anthropic", source: "alias" });
  expect(r.entry).toBe(config.models[0]);
});

test("an alias with model resolves that model", () => {
  const r = cat.resolve("commons-fixed", "anthropic");
  expect(r).toMatchObject({ model: "deepseek/deepseek-v4-flash", providerName: "openrouter", source: "alias" });
  expect(r.entry).toBe(config.models[2]);
});

test("an alias whose tier has no model throws CatalogError naming the alias", () => {
  expect(() => cat.resolve("commons-deep", "anthropic")).toThrow(CatalogError);
  expect(() => cat.resolve("commons-deep", "anthropic")).toThrow(/commons-deep/);
  expect(() => cat.resolve("commons-ghost", "anthropic")).toThrow(/commons-ghost/);
});

test("an unknown name passes through to defaults.<format>", () => {
  const r = cat.resolve("claude-haiku-4-5-20251001", "anthropic");
  expect(r).toMatchObject({ model: "claude-haiku-4-5-20251001", providerName: "anthropic", source: "passthrough", entry: undefined });
  expect(cat.resolve("gpt-x", "openai").providerName).toBe("openrouter");
});

test("an unknown name with no default for the format throws CatalogError", () => {
  const noDefault = new Catalog({ ...config, defaults: {} });
  expect(() => noDefault.resolve("gpt-x", "openai")).toThrow(CatalogError);
  expect(() => noDefault.resolve("gpt-x", "openai")).toThrow(/defaults\.openai/);
});

test("price returns undefined for an uncatalogued model", () => {
  expect(cat.price("claude-sonnet-5")).toEqual({ in: 2, out: 10 });
  expect(cat.price("claude-opus-5")).toBeUndefined();
  expect(cat.price("gpt-x")).toBeUndefined();
});

const kinded = new Catalog({ ...config, models: [{ name: "gpt-6", provider: "openrouter", tier: "balanced" }, ...config.models] });

test("pick: anthropic client prefers an anthropic-kind model of the tier even when an openai-kind one comes first", () => {
  expect(kinded.resolve("commons-auto", "anthropic").model).toBe("claude-sonnet-5");
  expect(kinded.resolve("commons-auto", "openai")).toMatchObject({ model: "gpt-6", providerName: "openrouter", source: "alias" });
});

test("pick: anthropic client with only openai-kind models in the tier gets the first of them", () => {
  const onlyOpenai = new Catalog({ ...config, models: [{ name: "gpt-6", provider: "openrouter", tier: "balanced" }, { name: "gpt-7", provider: "openrouter", tier: "balanced" }] });
  expect(onlyOpenai.resolve("commons-auto", "anthropic")).toMatchObject({ model: "gpt-6", providerName: "openrouter", source: "alias" });
  expect(() => onlyOpenai.resolve("commons-deep", "anthropic")).toThrow("aliases.commons-deep: no catalog model with tier deep");
});

test("pick: openai client with only anthropic-kind models in the tier → CatalogError naming openai clients; a model alias is not filtered", () => {
  expect(() => cat.resolve("commons-auto", "openai")).toThrow(CatalogError);
  expect(() => cat.resolve("commons-auto", "openai")).toThrow("aliases.commons-auto: no catalog model with tier balanced for openai clients");
  expect(() => cat.resolve("commons-auto", "openai")).not.toThrow(/M5|translation/);
  expect(cat.resolve("commons-fixed", "anthropic").model).toBe("deepseek/deepseek-v4-flash");
});

test("has: true for a catalog name, false for an alias or unknown name", () => {
  expect(cat.has("claude-opus-5")).toBe(true);
  expect(cat.has("commons-auto")).toBe(false);
  expect(cat.has("gpt-x")).toBe(false);
});

// M6.5: a discovered source next to the catalog
const FIXTURE = parseOpenRouter(JSON.parse(readFileSync(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8")));
const lists: Record<string, DiscoveredModel[]> = {
  openrouter: [
    ...FIXTURE,
    { id: "z-ai/glm-5.3", price: { in: 0.5, out: 2 }, context: 200000, tools: true },
    { id: "claude-sonnet-5", price: { in: 99, out: 99 }, context: null, tools: true }, // an anthropic catalog entry's name, also on openrouter
    { id: "deepseek/deepseek-v4-flash", price: { in: 0.1, out: 0.2 }, context: null, tools: true }, // a catalog entry without a yaml price
  ],
};
const source: DiscoveredSource = { models: (p) => lists[p] ?? [], find: (p, id) => lists[p]?.find((m) => m.id === id) };
const discConfig: Config = { ...config, providers: { ...config.providers, openrouter: { ...config.providers.openrouter!, discover: true } } };
const dcat = new Catalog(discConfig, source);

test("price: a yaml price wins over a discovered one for the same name; an uncatalogued discovered name gets its discovered price; unknown name → undefined", () => {
  expect(dcat.price("claude-sonnet-5")).toEqual({ in: 2, out: 10 });
  expect(dcat.price("claude-sonnet-5", "openrouter")).toEqual({ in: 2, out: 10 });
  expect(dcat.price("z-ai/glm-5.3")).toEqual({ in: 0.5, out: 2 });
  expect(dcat.price("z-ai/glm-5.3", "openrouter")).toEqual({ in: 0.5, out: 2 });
  expect(dcat.price("z-ai/glm-5.3", "anthropic")).toBeUndefined();
  expect(dcat.price("deepseek/deepseek-v4-flash")).toEqual({ in: 0.1, out: 0.2 }); // catalog entry, no price: line
  expect(dcat.price("gpt-x")).toBeUndefined();
  expect(dcat.price("gpt-x", "openrouter")).toBeUndefined();
  // without a provider only providers with discover: true are asked
  expect(new Catalog(config, source).price("z-ai/glm-5.3")).toBeUndefined();
  expect(new Catalog(discConfig).price("z-ai/glm-5.3")).toBeUndefined();
});

test("price of nvidia/nemotron-3-ultra-550b-a55b:free is { in: 0, out: 0 }, not undefined", () => {
  expect(dcat.price("nvidia/nemotron-3-ultra-550b-a55b:free")).toEqual({ in: 0, out: 0 });
  expect(dcat.price("nvidia/nemotron-3-ultra-550b-a55b:free", "openrouter")).toEqual({ in: 0, out: 0 });
});

test("resolveIn('openrouter', 'commons-auto', 'openai') equals resolve('commons-auto', 'openai')", () => {
  const oa = new Catalog({ ...discConfig, models: [{ name: "gpt-6", provider: "openrouter", tier: "balanced" }, ...config.models] }, source);
  expect(oa.resolveIn("openrouter", "commons-auto", "openai")).toEqual(oa.resolve("commons-auto", "openai"));
  expect(dcat.resolveIn("openrouter", "commons-fixed", "anthropic")).toEqual(dcat.resolve("commons-fixed", "anthropic"));
  expect(dcat.resolveIn("anthropic", "commons-auto", "anthropic")).toEqual(dcat.resolve("commons-auto", "anthropic")); // an alias may leave the scope (C1)
});

test("resolveIn('openrouter', 'claude-sonnet-5', 'openai') with that name a catalog entry of provider anthropic → passthrough on openrouter", () => {
  const r = dcat.resolveIn("openrouter", "claude-sonnet-5", "openai");
  expect(r).toEqual({ requested: "claude-sonnet-5", model: "claude-sonnet-5", providerName: "openrouter", provider: discConfig.providers.openrouter, entry: undefined, source: "passthrough" });
  expect(dcat.resolveIn("openrouter", "deepseek/deepseek-v4-flash", "openai")).toMatchObject({ providerName: "openrouter", entry: config.models[2], source: "catalog" });
  expect(dcat.resolveIn("anthropic", "claude-sonnet-5", "anthropic")).toMatchObject({ providerName: "anthropic", entry: config.models[0], source: "catalog" });
  expect(dcat.resolveIn("openrouter", "never/listed", "anthropic")).toMatchObject({ model: "never/listed", providerName: "openrouter", entry: undefined, source: "passthrough" });
});

test("resolveIn('nope', …) → CatalogError 'no provider named nope'", () => {
  expect(() => dcat.resolveIn("nope", "claude-sonnet-5", "openai")).toThrow(CatalogError);
  expect(() => dcat.resolveIn("nope", "commons-auto", "anthropic")).toThrow("no provider named nope");
  expect(() => dcat.resolveIn("toString", "x", "openai")).toThrow("no provider named toString");
});

test("providerModels('openrouter'): the catalog's openrouter entries in file order, then discovered ids A→Z, no duplicates", () => {
  const two = new Catalog({ ...discConfig, models: [{ name: "z-last/in-file", provider: "openrouter", tier: "deep" }, ...config.models] }, source);
  const list = two.providerModels("openrouter");
  expect(list.slice(0, 2)).toEqual(["z-last/in-file", "deepseek/deepseek-v4-flash"]);
  const rest = list.slice(2);
  expect(rest).toEqual([...rest].sort());
  expect(rest).toEqual(expect.arrayContaining(["z-ai/glm-5.3", "claude-sonnet-5", "nvidia/nemotron-3-ultra-550b-a55b:free"]));
  expect(new Set(list).size).toBe(list.length);
  expect(list).toHaveLength(2 + FIXTURE.length + 2);
  expect(two.providerModels("anthropic")).toEqual(["claude-sonnet-5", "claude-opus-5"]);
  expect(new Catalog(discConfig).providerModels("openrouter")).toEqual(["deepseek/deepseek-v4-flash"]);
  expect(two.providerModels("nope")).toEqual([]);
});

test("resolve() and has() results for every catalog name and alias of the M6 test config are unchanged with a discovered source attached", () => {
  const plain = new Catalog(discConfig);
  const outcome = (c: Catalog, name: string, format: Format) => {
    try {
      return c.resolve(name, format);
    } catch (e) {
      return (e as Error).message;
    }
  };
  const names = [...config.models.map((m) => m.name), ...Object.keys(config.aliases), "z-ai/glm-5.3", "gpt-x"];
  for (const name of names)
    for (const format of ["anthropic", "openai"] as const) {
      expect(outcome(dcat, name, format)).toEqual(outcome(plain, name, format));
      expect(dcat.has(name)).toBe(plain.has(name));
    }
  expect(dcat.has("z-ai/glm-5.3")).toBe(false);
});

test("price: a discovered entry with no price field at all is undefined, not {} (it would freeze an empty price into a run snapshot)", () => {
  const empty: DiscoveredSource = { models: () => [], find: (_p, id) => (id === "x/unpriced" ? { id, price: {}, context: null, tools: false } : undefined) };
  const c = new Catalog(discConfig, empty);
  expect(c.price("x/unpriced")).toBeUndefined();
  expect(c.price("x/unpriced", "openrouter")).toBeUndefined();
});

test("block: a blocked prefix is refused on that provider (passthrough and /p/<provider>), hidden from its list, allowed elsewhere", () => {
  const blocked = new Catalog({ ...discConfig, providers: { ...discConfig.providers, openrouter: { ...discConfig.providers.openrouter!, block: ["claude-", "z-ai/"] } } }, source);
  expect(() => blocked.resolve("z-ai/glm-5.3", "openai")).toThrow("z-ai/glm-5.3 is blocked on openrouter (block: z-ai/)");
  expect(() => blocked.resolveIn("openrouter", "claude-sonnet-5", "openai")).toThrow(CatalogError);
  expect(blocked.resolve("claude-sonnet-5", "anthropic").providerName).toBe("anthropic"); // the same name on its own provider
  expect(blocked.resolveIn("openrouter", "deepseek/deepseek-v4-flash", "openai").source).toBe("catalog");
  const list = blocked.providerModels("openrouter");
  expect(list).not.toContain("z-ai/glm-5.3");
  expect(list).not.toContain("claude-sonnet-5");
  expect(list).toContain("deepseek/deepseek-v4-flash");
});

test("onRung filters by family, rung and format", () => {
  const rungs = new Catalog({
    ...config,
    models: [
      { name: "a", provider: "openrouter", tier: "fast", family: "chat", rung: 1 },
      { name: "b", provider: "anthropic", tier: "fast", family: "chat", rung: 1 },
      { name: "c", provider: "openrouter", tier: "balanced", family: "chat", rung: 2 },
      { name: "d", provider: "openrouter", tier: "fast" },
    ],
  });
  const names = (r: ReturnType<Catalog["onRung"]>) => r.map((m) => m.model);
  expect(names(rungs.onRung("chat", 1, "openai"))).toEqual(["a"]);
  expect(names(rungs.onRung("chat", 1, "anthropic"))).toEqual(["a", "b"]);
  expect(names(rungs.onRung("code", 1, "openai"))).toEqual([]);
  expect(rungs.onRung("chat", 1, "openai")[0]).toMatchObject({ source: "alias", providerName: "openrouter" });
});

test("seeing: vision models for an image request; over the cap only the pick's own tier; with the ladder on only ladder models, same family at the nearest rung up", () => {
  const seers = ["v-fast", "v-deep", "v-judge", "v-chat2", "v-chat3", "v-code3"];
  const list: DiscoveredModel[] = seers.map((id) => ({ id, price: {}, context: null, tools: true, vision: true }));
  const discovered = { models: () => list, find: (_p: string, id: string) => list.find((m) => m.id === id) };
  const providers = { ...config.providers, openrouter: { ...config.providers.openrouter!, discover: true } };
  const models: ModelEntry[] = [
    { name: "v-deep", provider: "openrouter", tier: "deep" },
    { name: "v-judge", provider: "openrouter", tier: "deep" },
    { name: "v-fast", provider: "openrouter", tier: "fast" },
    { name: "v-chat3", provider: "openrouter", tier: "deep", family: "chat", rung: 3 },
    { name: "v-code3", provider: "openrouter", tier: "deep", family: "code", rung: 3 },
    { name: "v-chat2", provider: "openrouter", tier: "balanced", family: "chat", rung: 2 },
  ];
  const names = (r: Resolved[]) => r.map((m) => m.model);
  const m11 = new Catalog({ ...config, providers, models }, discovered);
  expect(names(m11.seeing("openai", { tier: "fast" }))).toEqual(["v-fast", "v-deep", "v-judge", "v-chat3", "v-code3", "v-chat2"]);
  expect(names(m11.seeing("openai", { tier: "fast", capped: true }))).toEqual(["v-fast"]); // over the cap: never a stronger tier
  expect(names(m11.seeing("openai", { tier: "balanced", capped: true }))).toEqual(["v-chat2"]);

  const ladder = new Catalog({ ...config, providers, models, routing: { ...config.routing, ladder: true } }, discovered);
  expect(names(ladder.seeing("openai", { tier: "fast", family: "chat", rung: 1 }))).toEqual(["v-chat2"]); // rung 1 has none: the nearest rung up
  expect(names(ladder.seeing("openai", { tier: "deep", family: "chat", rung: 3 }))).toEqual(["v-chat3"]);
  expect(names(ladder.seeing("openai", { tier: "fast", family: "chat", rung: 1, capped: true }))).toEqual([]); // over the cap: the same rung only
  expect(names(ladder.seeing("openai", { tier: "deep" }))).toEqual(["v-chat3", "v-code3"]); // no rung known (an M11 binding): ladder models of the tier only, never v-deep or the judge
});
