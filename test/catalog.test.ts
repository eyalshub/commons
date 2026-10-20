import { test, expect } from "vitest";
import { Catalog, CatalogError } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";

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
  memory: { enabled: true, quiet_minutes: 15, judge_model: "deepseek/deepseek-v4-flash", reflection_model: "deepseek/deepseek-v4-flash", max_memories_per_pass: 5, inject_limit: 5 },
  trajectory: { store_bodies: "full", mask_secrets: true },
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
