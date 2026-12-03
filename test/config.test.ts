import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, expect } from "vitest";
import { loadConfig, defaultConfigText, ConfigError } from "../src/config.ts";
import { ownSecrets } from "../src/profiles.ts";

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

const two = "providers: { anthropic: { kind: anthropic, key: $A }, oa: { kind: openai, url: http://localhost:1 } }\nmodels: [{ name: big, provider: anthropic, tier: deep }, { name: small, provider: anthropic, tier: fast }]\n";

test("memory defaults: enabled, quiet 15, judge and reflection model = first fast model, inject 5", () => {
  const c = loadConfig(write(two), { A: "k" });
  expect(c.memory).toEqual({ enabled: true, quiet_minutes: 15, judge_model: "small", reflection_model: "small", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, skip_projects: [], withheld_tools: ["search_web", "web_search_local", "fetch_url", "web_search", "webSearch", "WebSearch", "WebFetch", "reach_read", "reach_search", "reach_subtitle", "dish_lookup", "pantry_match", "cookbook_read"] });
  const given = loadConfig(write(two + "memory: { judge_model: big }\n"), { A: "k" });
  expect(given.memory.judge_model).toBe("big");
  expect(given.memory.reflection_model).toBe("small");
});

test("memory enabled with no fast model and no judge_model is a ConfigError naming memory.judge_model", () => {
  const file = write(base.replace("tier: fast", "tier: deep") + "memory: { enabled: true }\n");
  expect(() => loadConfig(file, { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(file, { A: "k" })).toThrow(/^memory\.judge_model: no catalog model with tier fast/);
  const ghost = write(base + "memory: { judge_model: ghost }\n");
  expect(() => loadConfig(ghost, { A: "k" })).toThrow(/memory\.judge_model: no catalog model named ghost/);
});

test("no fast model and no memory.enabled given: memory defaults to off, so an M1 config still loads", () => {
  const c = loadConfig(write(base.replace("tier: fast", "tier: deep")), { A: "k" });
  expect(c.memory).toMatchObject({ enabled: false, judge_model: "" });
  expect(loadConfig(write(base.replace("tier: fast", "tier: deep") + "memory: { inject_limit: 3 }\n"), { A: "k" }).memory.enabled).toBe(false);
});

test("memory.enabled: false with no fast model loads", () => {
  const c = loadConfig(write(base.replace("tier: fast", "tier: deep") + "memory: { enabled: false }\n"), { A: "k" });
  expect(c.memory.enabled).toBe(false);
});

test("memory.embedding.provider must be kind openai", () => {
  const bad = write(two + "memory: { embedding: { provider: anthropic, model: e } }\n");
  expect(() => loadConfig(bad, { A: "k" })).toThrow(/^memory\.embedding\.provider: anthropic is not kind openai/);
  const missing = write(two + "memory: { embedding: { provider: nope, model: e } }\n");
  expect(() => loadConfig(missing, { A: "k" })).toThrow(/^memory\.embedding\.provider: nope is not a provider/);
  const c = loadConfig(write(two + "memory: { embedding: { provider: oa, model: e } }\n"), { A: "k" });
  expect(c.memory.embedding).toEqual({ provider: "oa", model: "e" });
});

test("defaultConfigText contains a memory block with embedding commented out", () => {
  const all = { ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", OPENROUTER_API_KEY: "x" };
  const text = defaultConfigText(all);
  expect(text).toMatch(/\nmemory:\n  enabled: true\n/);
  expect(text).toMatch(/\n  # embedding: \{ provider: openai, model: text-embedding-3-small \}/);
  const c = loadConfig(write(text), all);
  expect(c.memory).toMatchObject({ enabled: true, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5" });
  expect(c.memory.embedding).toBeUndefined();
  // without the anthropic key its model lines are off and the first fast model is openrouter's
  expect(loadConfig(write(defaultConfigText({ OPENROUTER_API_KEY: "x" })), { OPENROUTER_API_KEY: "x" }).memory.judge_model).toBe("deepseek/deepseek-v4-flash");
});

test("quiet_minutes, max_memories_per_pass and inject_limit must be positive integers", () => {
  expect(() => loadConfig(write(base + "memory: { inject_limit: 0 }\n"), { A: "k" })).toThrow(/^memory\.inject_limit: /);
  expect(() => loadConfig(write(base + "memory: { quiet_minutes: -1 }\n"), { A: "k" })).toThrow(/^memory\.quiet_minutes: /);
  expect(() => loadConfig(write(base + "memory: { max_memories_per_pass: 1.5 }\n"), { A: "k" })).toThrow(/^memory\.max_memories_per_pass: /);
});

test("config: clients with $ENV tokens, mode, side_models defaults; require_token false; timezone default and invalid zone refused", () => {
  const plain = loadConfig(write(base), { A: "k" });
  expect(plain.clients).toEqual({});
  expect(plain.require_token).toBe(false);
  expect(plain.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(plain.listen_extra).toEqual([]);
  expect(plain.dashboard).toEqual({ thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 });

  const clients = `${base}clients:
  librechat: { token: $LC, mode: chat, side_models: [commons-task] }
  openwebui: { token: $OW, mode: chat, project: home, session_header: X-OpenWebUI-Chat-Id }
  claude: { token: $CC }
require_token: true
timezone: Asia/Jerusalem
`;
  const c = loadConfig(write(clients), { A: "k", LC: "lc-token-0123456789", OW: "ow-token-0123456789", CC: "cc-token-0123456789" });
  expect(c.clients).toEqual({
    librechat: { token: "lc-token-0123456789", mode: "chat", project: "personal", side_models: ["commons-task"] },
    openwebui: { token: "ow-token-0123456789", mode: "chat", project: "home", side_models: [], session_header: "x-openwebui-chat-id" },
    claude: { token: "cc-token-0123456789", mode: "agent", side_models: [] },
  });
  expect(c.require_token).toBe(true);
  expect(c.timezone).toBe("Asia/Jerusalem");
  expect(() => loadConfig(write(clients), { A: "k", LC: "lc-token-0123456789", OW: "ow-token-0123456789" })).toThrow(/clients\.claude\.token: \$CC is not set/);
  expect(() => loadConfig(write(`${base}timezone: Mars/Olympus\n`), { A: "k" })).toThrow(/timezone: Mars\/Olympus is not an IANA time zone/);
  expect(() => loadConfig(write(`${base}clients: { x: { token: t, mode: robot } }\n`), { A: "k" })).toThrow(ConfigError);
  // a short token would mask every occurrence of an ordinary word; an unset one is "" only for read-only commands
  expect(() => loadConfig(write(`${base}clients: { x: { token: chat, mode: chat } }\n`), { A: "k" })).toThrow(/clients\.x\.token: must be at least 16 characters/);
  expect(loadConfig(write(clients), { A: "k" }, { allowMissingKeys: true }).clients.claude!.token).toBe("");
});

test("listen_extra: a non-empty list is a ConfigError naming the field (a container reaches 127.0.0.1 via host.docker.internal); empty or absent is fine", () => {
  const base = "providers:\n  a: { kind: anthropic, key: $A }\n";
  expect(() => loadConfig(write(`${base}listen_extra: ["0.0.0.0"]\n`), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(`${base}listen_extra: ["0.0.0.0"]\n`), { A: "k" })).toThrow(/listen_extra: not supported: a container reaches 127\.0\.0\.1 via host\.docker\.internal; see README/);
  expect(loadConfig(write(`${base}listen_extra: []\n`), { A: "k" }).listen_extra).toEqual([]);
  expect(loadConfig(write(base), { A: "k" }).listen_extra).toEqual([]);
});

test("config: memory.withheld_tools defaults to the twelve names; an empty list is accepted; a non-string entry is a ConfigError", () => {
  expect(loadConfig(write(base), { A: "k" }).memory.withheld_tools).toEqual(["search_web", "web_search_local", "fetch_url", "web_search", "webSearch", "WebSearch", "WebFetch", "reach_read", "reach_search", "reach_subtitle", "dish_lookup", "pantry_match", "cookbook_read"]);
  expect(loadConfig(write(base + "memory: { withheld_tools: [] }\n"), { A: "k" }).memory.withheld_tools).toEqual([]);
  expect(() => loadConfig(write(base + "memory: { withheld_tools: [search_web, 3] }\n"), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(base + "memory: { withheld_tools: [search_web, 3] }\n"), { A: "k" })).toThrow(/^memory\.withheld_tools\[1\]: /);
});

test("config: routing.read_agent is optional (unset = off) and takes a model name", () => {
  expect(loadConfig(write(base), { A: "k" }).routing.read_agent).toBeUndefined();
  expect(loadConfig(write(base + "routing: { read_agent: openclaw/read }\n"), { A: "k" }).routing.read_agent).toBe("openclaw/read");
});

test("config: providers accept strip_tools, default false", () => {
  expect(loadConfig(write(base), { A: "k" }).providers.anthropic.strip_tools).toBe(false);
  expect(loadConfig(write(base.replace("key: $A }", "key: $A, strip_tools: true }")), { A: "k" }).providers.anthropic.strip_tools).toBe(true);
});

test("config: providers accept session_user, default false", () => {
  expect(loadConfig(write(base), { A: "k" }).providers.anthropic.session_user).toBe(false);
  expect(loadConfig(write(base.replace("key: $A }", "key: $A, session_user: true }")), { A: "k" }).providers.anthropic.session_user).toBe(true);
});

test("config: discover defaults false; discovery.refresh_hours defaults 6; 0, 'x' or below 0.1 is a ConfigError naming discovery.refresh_hours", () => {
  const c = loadConfig(write(base), { A: "k" });
  expect(c.providers.anthropic.discover).toBe(false);
  expect(c.discovery).toEqual({ refresh_hours: 6 });
  const on = loadConfig(write(`${base}discovery: { refresh_hours: 0.5 }\n`.replace("key: $A }", "key: $A, discover: true }")), { A: "k" });
  expect(on.providers.anthropic.discover).toBe(true);
  expect(on.discovery.refresh_hours).toBe(0.5);
  for (const bad of ["0", "x", "-1", "0.0000001"]) {
    const file = write(`${base}discovery: { refresh_hours: ${bad} }\n`);
    expect(() => loadConfig(file, { A: "k" })).toThrow(ConfigError);
    expect(() => loadConfig(file, { A: "k" })).toThrow(/^discovery\.refresh_hours: /);
  }
  expect(() => loadConfig(write(base.replace("key: $A }", "key: $A, discover: yes-please }")), { A: "k" })).toThrow(/providers\.anthropic\.discover/);
});

test("config: inject_budget_bytes default 32768; 0 is a ConfigError", () => {
  expect(loadConfig(write(two), { A: "k" }).memory.inject_budget_bytes).toBe(32768);
  expect(loadConfig(write(two + "memory: { inject_budget_bytes: 1000 }\n"), { A: "k" }).memory.inject_budget_bytes).toBe(1000);
  expect(() => loadConfig(write(base + "memory: { inject_budget_bytes: 0 }\n"), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(base + "memory: { inject_budget_bytes: 0 }\n"), { A: "k" })).toThrow(/^memory\.inject_budget_bytes: /);
});

test("block: a catalog entry under a blocked prefix of its provider is a config error", () => {
  const text = "providers: { or: { kind: openai, url: http://x, block: [anthropic/] } }\nmodels: [{ name: anthropic/claude-haiku-5.5, provider: or, tier: fast }]\n";
  expect(() => loadConfig(write(text), {})).toThrow("models[0].name: anthropic/claude-haiku-5.5 is blocked on or (block: anthropic/)");
  expect(loadConfig(write(text.replace("anthropic/claude", "deepseek/x")), {}).providers.or.block).toEqual(["anthropic/"]);
});

test("config: tools defaults; memory.withheld_tools default includes reach_read, reach_search, reach_subtitle; timeout_s 0 is a ConfigError", () => {
  const c = loadConfig(write(base), { A: "k" });
  expect(c.tools).toEqual({ reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: join(homedir(), "commons-data", "cookbook.db"), max_chars: 20000 } });
  expect(c.memory.withheld_tools).toEqual(expect.arrayContaining(["search_web", "web_search_local", "fetch_url", "web_search", "webSearch", "WebSearch", "WebFetch", "reach_read", "reach_search", "reach_subtitle"]));
  expect(loadConfig(write(base + "tools: { reach: { enabled: true, command: /opt/agent-reach } }\n"), { A: "k" }).tools.reach).toMatchObject({ enabled: true, command: "/opt/agent-reach", timeout_s: 60 });
  for (const bad of ["timeout_s: 0", "max_chars: 50", "concurrency: 0", "concurrency: 33", "command: ''"]) {
    const file = write(`${base}tools: { reach: { ${bad} } }\n`);
    expect(() => loadConfig(file, { A: "k" })).toThrow(ConfigError);
    expect(() => loadConfig(file, { A: "k" })).toThrow(new RegExp(`^tools\.reach\.${bad.split(":")[0]}: `));
  }
});

test("config backup: off by default, keep 7; ~ in dir is the home folder (M10.5 §4.2)", () => {
  expect(loadConfig(write(base), { A: "k" }).backup).toEqual({ dir: null, keep: 7 });
  expect(loadConfig(write(base + "backup: { dir: ~/commons-backups/db, keep: 3 }\n"), { A: "k" }).backup).toEqual({ dir: join(homedir(), "commons-backups/db"), keep: 3 });
  expect(() => loadConfig(write(base + "backup: { keep: 0 }\n"), { A: "k" })).toThrow(/backup\.keep/);
});

test("measure: defaults", () => {
  const file = write(base);
  expect(loadConfig(file, { A: "k" }).measure).toEqual({
    tool_result_warn_chars: 30000, search_tools: ["search_web", "web_search_local"], baselines_dir: join(dirname(file), "docs/notes/baselines"), review_model: null, review_max_chars: 12000,
  });
});

test("measure.baselines_dir: relative is the config file's folder, not the cwd; absolute and ~ stay", () => {
  const file = write(base + "measure: { baselines_dir: ../shared/baselines }\n");
  expect(loadConfig(file, { A: "k" }).measure.baselines_dir).toBe(join(dirname(file), "../shared/baselines"));
  const abs = join(tmpdir(), "abs-baselines");
  expect(loadConfig(write(base + `measure: { baselines_dir: ${JSON.stringify(abs)} }\n`), { A: "k" }).measure.baselines_dir).toBe(abs);
  expect(loadConfig(write(base + "measure: { baselines_dir: ~/b }\n"), { A: "k" }).measure.baselines_dir).toBe(join(homedir(), "b"));
});

test("measure: tool_result_warn_chars 0 and review_max_chars 100 are ConfigErrors", () => {
  for (const bad of ["tool_result_warn_chars: 0", "review_max_chars: 100"]) {
    const file = write(`${base}measure: { ${bad} }\n`);
    expect(() => loadConfig(file, { A: "k" })).toThrow(ConfigError);
    expect(() => loadConfig(file, { A: "k" })).toThrow(new RegExp(`^measure\.${bad.split(":")[0]}: `));
  }
});

test("measure.review_model must be a catalog model", () => {
  expect(loadConfig(write(base + "measure: { review_model: m }\n"), { A: "k" }).measure.review_model).toBe("m");
  expect(() => loadConfig(write(base + "measure: { review_model: nope }\n"), { A: "k" })).toThrow(/^measure\.review_model: no catalog model named nope/);
});

test("config: tools.cookbook takes enabled, db (with ~ expanded) and max_chars; max_chars 50 is a ConfigError", () => {
  expect(loadConfig(write(base + "tools: { cookbook: { enabled: true, db: ~/data/cb.db } }\n"), { A: "k" }).tools.cookbook).toEqual({ enabled: true, db: join(homedir(), "data/cb.db"), max_chars: 20000 });
  expect(() => loadConfig(write(base + "tools: { cookbook: { max_chars: 50 } }\n"), { A: "k" })).toThrow(/^tools\.cookbook\.max_chars: /);
});

test("model family and rung are optional and parsed", () => {
  const c = loadConfig(write(base.replace("tier: fast }", "tier: fast, family: code, rung: 1 }, { name: n, provider: anthropic, tier: fast }")), { A: "k" });
  expect([c.models[0].family, c.models[0].rung]).toEqual(["code", 1]);
  expect([c.models[1].family, c.models[1].rung]).toEqual([undefined, undefined]);
});

test("rung outside 1-3 or an unknown family is a config error", () => {
  expect(() => loadConfig(write(base.replace("tier: fast", "tier: fast, family: chat, rung: 4")), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(base.replace("tier: fast", "tier: fast, family: writing, rung: 1")), { A: "k" })).toThrow(ConfigError);
});

test("family without rung, or rung without family, is a config error", () => {
  expect(() => loadConfig(write(base.replace("tier: fast", "tier: fast, family: chat")), { A: "k" })).toThrow("model m: family and rung go together");
  expect(() => loadConfig(write(base.replace("tier: fast", "tier: fast, rung: 2")), { A: "k" })).toThrow("model m: family and rung go together");
});

test("routing ladder defaults", () => {
  const r = loadConfig(write(base + "routing: {}\n"), { A: "k" }).routing;
  expect([r.ladder, r.lambda, r.judge_max_chars]).toEqual([false, 10, 6000]);
});

test("guardrails defaults", () => {
  const want = { enabled: false, judge_model: null, allow_free_judge: false, models: [], max_usd_per_scan: 2, max_output_tokens: 300, concurrency: 2, data_dir: join(homedir(), ".commons/guardrails") };
  expect(loadConfig(write(base), { A: "k" }).guardrails).toEqual(want);
  expect(loadConfig(write(base + "guardrails: {}\n"), { A: "k" }).guardrails).toEqual(want);
});

test("max_usd_per_scan must be positive", () => {
  for (const v of [0, -1]) expect(() => loadConfig(write(base + `guardrails: { max_usd_per_scan: ${v} }\n`), { A: "k" })).toThrow(/^guardrails\.max_usd_per_scan: /);
});

test("concurrency 1..8", () => {
  for (const v of [0, 9, 1.5]) expect(() => loadConfig(write(base + `guardrails: { concurrency: ${v} }\n`), { A: "k" })).toThrow(/^guardrails\.concurrency: /);
  expect(loadConfig(write(base + "guardrails: { concurrency: 8 }\n"), { A: "k" }).guardrails?.concurrency).toBe(8);
});

const jevYaml = "routing: { jev: { key: $TYPESAFE_API_KEY } }\n";

test("routing.jev: absent stays undefined; set with only key fills every spec §4 default", () => {
  expect(loadConfig(write(base), { A: "k" }).routing.jev).toBeUndefined();
  expect(loadConfig(write(base + jevYaml), { A: "k", TYPESAFE_API_KEY: "k-test-jev-0001" }).routing.jev).toEqual({
    key: "k-test-jev-0001", model: "jev-1.14.0", url: "https://api.typesafe.ai/v1/systemone", timeout_ms: 1000, max_chars: 6000, context_turns: 4, context_chars: 400,
    price_in_per_mtok: 0.042, small_p: 0.6, min_confidence: 0.5, strong_p: 0.35, opener_p: 0.7, turn_checks: true,
  });
});

test("routing.jev: probabilities outside [0,1] and timeout_ms under 100 are rejected", () => {
  expect(() => loadConfig(write(base + "routing: { jev: { key: x, small_p: 1.2 } }\n"), { A: "k" })).toThrow(/routing\.jev\.small_p: /);
  expect(() => loadConfig(write(base + "routing: { jev: { key: x, small_p: 1.2 } }\n"), { A: "k" })).toThrow(ConfigError);
  expect(() => loadConfig(write(base + "routing: { jev: { key: x, timeout_ms: 50 } }\n"), { A: "k" })).toThrow(/routing\.jev\.timeout_ms: /);
});

test("ownSecrets includes routing.jev.key", () => {
  expect(ownSecrets(loadConfig(write(base + jevYaml), { A: "k", TYPESAFE_API_KEY: "k-test-jev-0001" }))).toContain("k-test-jev-0001");
});
