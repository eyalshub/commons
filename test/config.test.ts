import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { loadConfig, defaultConfigText, ConfigError } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "cm-config-"));
let n = 0;
/** Writes a yaml file and returns its path. */
function write(text: string): string {
  const file = join(dir, `c${n++}.yaml`);
  writeFileSync(file, text);
  return file;
}
const base = "providers: { anthropic: { kind: anthropic, key: $A } }\nmodels: [{ name: m, provider: anthropic, tier: fast }]\n";

test("expands $ENV in keys and applies defaults", () => {
  const c = loadConfig(write(base), { A: "sk-x" });
  expect(c.providers.anthropic.key).toBe("sk-x");
  expect(c.port).toBe(4000);
  expect(c.data_dir).toMatch(/\.commons$/);
  expect(c.defaults.anthropic).toBe("anthropic"); // first provider of that kind
  expect(c.trajectory).toEqual({ store_bodies: "full", mask_secrets: true });
});

test("a missing env var names the variable", () => {
  expect(() => loadConfig(write(base), {})).toThrow(/providers\.anthropic\.key: \$A is not set/);
  expect(() => loadConfig(write(base), {})).toThrow(ConfigError);
});

test("a model naming an unknown provider fails", () => {
  const file = write(base.replace("provider: anthropic", "provider: nope"));
  expect(() => loadConfig(file, { A: "k" })).toThrow(/models\[0\]\.provider: nope is not a provider/);
});

test("an unknown tier fails", () => {
  const file = write(base.replace("tier: fast", "tier: huge"));
  expect(() => loadConfig(file, { A: "k" })).toThrow(/tier/);
});

test("an alias must have pick or model", () => {
  const file = write(base + "aliases: { a: {} }\n");
  expect(() => loadConfig(file, { A: "k" })).toThrow(/aliases\.a/);
});

test("~ in data_dir expands to the home directory", () => {
  const c = loadConfig(write(base + "data_dir: ~/x\n"), { A: "k" });
  expect(c.data_dir).toBe(join(homedir(), "x"));
});

test("defaultConfigText detects keys present in env", () => {
  expect(defaultConfigText({ OPENROUTER_API_KEY: "x" })).toMatch(/openrouter:\s*\{ kind: openai/);
  expect(defaultConfigText({})).toMatch(/# openrouter/);
});

test("defaultConfigText output loads without any key in env", () => {
  const c = loadConfig(write(defaultConfigText({})), {});
  expect(Object.keys(c.providers)).toEqual(["ollama"]);
  expect(c.defaults.openai).toBe("ollama");
  expect(c.models.map((m) => m.name)).toEqual(["qwen3-coder"]);
});

test("commons.example.yaml is defaultConfigText with every provider on", () => {
  const all = { ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", OPENROUTER_API_KEY: "x" };
  const example = readFileSync("commons.example.yaml", "utf8").replace(/\r\n/g, "\n"); // autocrlf checkouts
  expect(example).toBe(defaultConfigText(all));
  const c = loadConfig("commons.example.yaml", all);
  expect(c.defaults).toEqual({ anthropic: "anthropic", openai: "openrouter" });
  expect(c.models).toHaveLength(5);
});

test("a yaml syntax error is a ConfigError naming the file", () => {
  expect(() => loadConfig(write("providers: [\n"), {})).toThrow(ConfigError);
  expect(() => loadConfig(write("providers: [\n"), {})).toThrow(/^commons\.yaml: /);
});

test("an empty file reports providers as required", () => {
  expect(() => loadConfig(write(""), {})).toThrow(/^providers: Required/);
});

test("an empty-string env var counts as not set", () => {
  expect(() => loadConfig(write(base), { A: "" })).toThrow(/\$A is not set/);
});

test("an absent defaults entry is not reported", () => {
  const c = loadConfig(write(base + "defaults: { anthropic: anthropic, openai: ~ }\n"), { A: "k" });
  expect(c.defaults).toEqual({ anthropic: "anthropic" });
});

test("an alias with both pick and model fails", () => {
  const file = write(base + "aliases: { a: { pick: fast, model: m } }\n");
  expect(() => loadConfig(file, { A: "k" })).toThrow(/aliases\.a: pick or model, not both/);
});

test("an alias naming a model outside the catalog fails at load", () => {
  const file = write(base + "aliases: { a: { model: ghost } }\n");
  expect(() => loadConfig(file, { A: "k" })).toThrow(/aliases\.a: no catalog model named ghost/);
});

test("a top level that is not a mapping names the file", () => {
  expect(() => loadConfig(write("- a\n"), {})).toThrow(/^commons\.yaml: top level must be a mapping$/);
  expect(() => loadConfig(write("just text\n"), {})).toThrow(ConfigError);
});

test("allowMissingKeys leaves an unset variable as an empty string instead of throwing", () => {
  const c = loadConfig(write(base), {}, { allowMissingKeys: true });
  expect(c.providers.anthropic!.key).toBe("");
  expect(() => loadConfig(write(base), {}, { allowMissingKeys: false })).toThrow(/\$A is not set/);
});
