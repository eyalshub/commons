import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export type Tier = "fast" | "balanced" | "code" | "deep" | "long_context";
export type Price = {
  in?: number;
  out?: number;
  cache_read?: number;
  cache_write?: number;
};
export type Provider = {
  kind: "anthropic" | "openai";
  key?: string;
  url?: string;
  discover?: boolean;
  block?: string[];
  session_user?: boolean;
  strip_tools?: boolean;
}; // discover: fetch its model list (M6.5); default false. block: model-name prefixes refused on this provider. session_user: send the conversation as the OpenAI `user` (OpenClaw Stage B); default false. strip_tools: send no client tools or tool messages (OpenClaw Stage 0b); default false
export type Family = "chat" | "code" | "deep";
export type Rung = 1 | 2 | 3;
export type ModelEntry = {
  name: string;
  provider: string;
  tier: Tier;
  price?: Price;
  family?: Family;
  rung?: Rung;
}; // family + rung: ladder candidates (routing ladder §5.2); both or it is never one
export type MemoryConfig = {
  enabled: boolean; // default true
  quiet_minutes: number; // default 15 (M3)
  judge_model: string; // default: the first catalog model with tier fast; "" only when memory is disabled and none exists
  reflection_model: string; // same default (M3)
  embedding?: { provider: string; model: string }; // optional; the provider must be kind openai
  max_memories_per_pass: number; // default 5 (M3)
  inject_limit: number; // default 5
  inject_budget_bytes: number; // M7: bytes of memory items a conversation may carry; default 32768
  withheld_tools: string[]; // M7: tool names whose results reflection never sees; exact, case-sensitive; [] turns it off
  skip_projects?: string[]; // M10.5: projects whose conversations are never reflected (smokes, tests); always set by loadConfig
};
export type ToolsConfig = {
  reach: {
    enabled: boolean;
    command: string;
    timeout_s: number;
    max_chars: number;
    concurrency: number;
  };
  cookbook: { enabled: boolean; db: string; max_chars: number };
}; // M7.5: /tools, agent-reach subprocesses; chef §5.3: the cookbook corpus
export type GuardrailsConfig = {
  enabled: boolean;
  judge_model: string | null;
  allow_free_judge: boolean;
  models: string[];
  max_usd_per_scan: number;
  max_output_tokens: number;
  concurrency: number;
  data_dir: string;
}; // guardrails spec §6.2
export type Config = {
  port: number;
  data_dir: string;
  providers: Record<string, Provider>;
  models: ModelEntry[];
  aliases: Record<string, { pick?: Tier; model?: string }>;
  defaults: { anthropic?: string; openai?: string };
  memory: MemoryConfig;
  trajectory: {
    store_bodies: "full" | "delta" | "none";
    mask_secrets: boolean;
  };
  clients: Record<string, ClientProfile>; // default {}
  require_token: boolean; // default false (D4)
  timezone: string; // IANA; default the system zone
  listen_extra: string[]; // always []: a non-empty list is refused (Stage 0: a container reaches 127.0.0.1)
  dashboard: {
    thresholds: Record<string, number>;
    daily_spend_cap_usd: number;
    storage_warn_gb: number;
  };
  discovery: { refresh_hours: number }; // default 6 (M6.5)
  routing: RoutingConfig;
  tools: ToolsConfig; // default enabled false (M7.5 D2)
  backup?: BackupConfig; // M10.5: always set by loadConfig; absent means off
  spend?: SpendConfig; // M10.5: always set by loadConfig; optional so a hand-built config (tests) has no limit
  measure: MeasureConfig; // M10.6 §3.3
  guardrails?: GuardrailsConfig; // always set by loadConfig; optional so a hand-built config (tests) is off
};
/** Classifier defaults, shared by the schema and classify() for hand-built configs. Timeout: live 2026-11-17, deepseek-v4-flash via OpenRouter, short calls p50 2.3 s, p90 4.9 s. */
export const CLASSIFIER_DEFAULTS = {
  timeout_ms: 6000,
  max_chars: 4000,
} as const;

/**
 * M7 D2: `fallback` (default true) tries one other model of a `pick` alias's tier. M11: smart routing of `commons-auto` chats.
 * The M11 fields are always set by loadConfig; optional so a hand-built config (tests) keeps today's routing (smart off).
 */
export type RoutingConfig = {
  fallback: boolean;
  smart?: boolean; // M11 §5.1: default true in loadConfig
  classifier?: string; // catalog model that sizes the first message
  classifier_timeout_ms?: number;
  classifier_max_chars?: number;
  baseline?: string; // savings are measured against this model; default: the model commons-auto's pick resolves to
  daily_cap_usd?: number | null; // over it, new routed chats bind fast
  min_confidence?: number; // M11 Amendment A §10.1: a `fast` answer below it binds balanced
  signals?: boolean; // M11 Amendment A §10.2: regenerate / correction turns trigger the one upgrade
  explore?: number; // share of new chats bound to another model of the tier, to gather per-model data
  explore_max_ratio?: number; // an explored model's in + out price is at most this multiple of the tier's first
  ladder?: boolean; // routing ladder §5.1: family + rung routing of commons-auto chats; default false
  lambda?: number; // §6.1: score = success − lambda × cost_usd per conversation; default 10
  judge_max_chars?: number; // §6.5: commons judge trims the transcript middle to this; default 6000
  read_agent?: string; // OpenClaw Stage B1.5: commons-auto sends a message tagged @read (or naming /projects/) to this catalog model; unset = off
  jev?: JevConfig; // Jev router §4: Jev classifies ladder chats first; absent = the ladder classifier only
  tool_worker?: string; // catalog model used during mid-turn tool loops instead of a heavy Rung 3 model
  max_tool_rounds?: number; // circuit breaker: max tool rounds per user turn before forcing synthesis; default 6
  tool_result_max_chars?: number; // trims new tool outputs in the current turn to prevent context explosion; default 4000
};

/** Jev router spec §4: TypeSafe's Jev judges family and complexity; the probability thresholds drive `jevRung`. */
export type JevConfig = {
  key: string;
  model: string;
  url: string;
  timeout_ms: number;
  max_chars: number;
  context_turns: number;
  context_chars: number;
  price_in_per_mtok: number;
  small_p: number;
  min_confidence: number;
  strong_p: number;
  opener_p: number;
  turn_checks: boolean;
};
/** M10.6 §3.3: thresholds and paths of the measurement baseline; review_model null = the paid candidate review is off. */
export type MeasureConfig = {
  tool_result_warn_chars: number;
  search_tools: string[];
  baselines_dir: string;
  review_model: string | null;
  review_max_chars: number;
};
/** M10.5 §2.2: USD per local day over every request except dashboard actions; `false` in YAML (null here) turns a level off. */
/** M10.5 §4.2: serve writes one copy of commons.db a day into `dir` and keeps the newest `keep`; off when dir is null. */
export type BackupConfig = { dir: string | null; keep: number };
export type SpendConfig = { warn_usd: number | null; hard_usd: number | null };
/** A client known by its token (M6 §6.1); project defaults to "personal" in chat mode (D3). */
export type ClientProfile = {
  token: string;
  mode: "chat" | "agent";
  project?: string;
  side_models: string[];
  session_header?: string;
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TIERS = ["fast", "balanced", "code", "deep", "long_context"] as const;
const KINDS = ["anthropic", "openai"] as const;

/** A spend level in USD, or `false` to turn it off (YAML null means "the default" here, as everywhere in this file). */
const usdOrOff = z
  .union([z.number().nonnegative(), z.literal(false)])
  .transform((v) => (v === false ? null : v));

const schema = z
  .object({
    port: z.number().int().default(4000),
    data_dir: z.string().default("~/.commons"),
    providers: z.record(
      z.object({
        kind: z.enum(KINDS),
        key: z.string().optional(),
        url: z.string().optional(),
        discover: z.boolean().default(false),
        block: z.array(z.string().min(1)).optional(),
        session_user: z.boolean().default(false),
        strip_tools: z.boolean().default(false),
      }),
    ),
    models: z
      .array(
        z.object({
          name: z.string(),
          provider: z.string(),
          tier: z.enum(TIERS),
          family: z.enum(["chat", "code", "deep"]).optional(),
          rung: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
          price: z
            .object({
              in: z.number(),
              out: z.number(),
              cache_read: z.number(),
              cache_write: z.number(),
            })
            .partial()
            .optional(),
        }),
      )
      .default([]),
    aliases: z
      .record(
        z
          .object({
            pick: z.enum(TIERS).optional(),
            model: z.string().optional(),
          })
          .refine((a) => a.pick || a.model, "needs pick or model")
          .refine((a) => !(a.pick && a.model), "pick or model, not both"),
      )
      .default({}),
    defaults: z
      .object({
        anthropic: z.string().optional(),
        openai: z.string().optional(),
      })
      .default({}),
    memory: z
      .object({
        enabled: z.boolean().optional(), // default in superRefine: on unless no judge model can be found
        quiet_minutes: z.number().int().positive().default(15),
        judge_model: z.string().optional(),
        reflection_model: z.string().optional(),
        embedding: z
          .object({ provider: z.string(), model: z.string() })
          .optional(),
        max_memories_per_pass: z.number().int().positive().default(5),
        inject_limit: z.number().int().positive().default(5),
        inject_budget_bytes: z.number().int().positive().default(32768),
        skip_projects: z.array(z.string()).default([]),
        withheld_tools: z
          .array(z.string())
          .default([
            "search_web",
            "web_search_local",
            "fetch_url",
            "web_search",
            "webSearch",
            "WebSearch",
            "WebFetch",
            "reach_read",
            "reach_search",
            "reach_subtitle",
            "dish_lookup",
            "pantry_match",
            "cookbook_read",
          ]),
      })
      .default({}),
    trajectory: z
      .object({
        store_bodies: z.enum(["full", "delta", "none"]).default("full"),
        mask_secrets: z.boolean().default(true),
      })
      .default({}),
    clients: z
      .record(
        z
          .object({
            token: z.string(),
            mode: z.enum(["chat", "agent"]).default("agent"),
            project: z.string().optional(),
            side_models: z.array(z.string()).default([]),
            session_header: z
              .string()
              .transform((h) => h.toLowerCase())
              .optional(), // node:http lower-cases header names
          })
          .transform((p) =>
            p.mode === "chat" ? { ...p, project: p.project ?? "personal" } : p,
          ),
      )
      .default({}),
    require_token: z.boolean().default(false),
    timezone: z
      .string()
      .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    listen_extra: z
      .array(z.string())
      .max(
        0,
        "not supported: a container reaches 127.0.0.1 via host.docker.internal; see README",
      )
      .default([]),
    dashboard: z
      .object({
        thresholds: z.record(z.number()).default({}),
        daily_spend_cap_usd: z.number().nonnegative().default(1),
        storage_warn_gb: z.number().positive().default(10),
      })
      .default({}),
    spend: z
      .object({ warn_usd: usdOrOff.default(1), hard_usd: usdOrOff.default(3) })
      .refine(
        (s) =>
          s.hard_usd === null ||
          s.warn_usd === null ||
          s.hard_usd >= s.warn_usd,
        { message: "must be at least spend.warn_usd", path: ["hard_usd"] },
      )
      .default({}),
    backup: z
      .object({
        dir: z
          .string()
          .min(1)
          .optional()
          .transform((d) => d ?? null),
        keep: z.number().int().min(1).default(7),
      })
      .default({}),
    measure: z
      .object({
        tool_result_warn_chars: z.number().int().min(1000).default(30000),
        search_tools: z.array(z.string().min(1)).default(["search_web", "web_search_local"]),
        baselines_dir: z.string().min(1).default("docs/notes/baselines"),
        review_model: z
          .string()
          .optional()
          .transform((m) => m ?? null),
        review_max_chars: z.number().int().min(1000).default(12000),
      })
      .default({}),
    discovery: z
      .object({ refresh_hours: z.number().min(0.1).default(6) })
      .default({}),
    routing: z
      .object({
        fallback: z.boolean().default(true),
        smart: z.boolean().default(true),
        classifier: z.string().min(1).default("deepseek/deepseek-v4-flash"),
        classifier_timeout_ms: z
          .number()
          .int()
          .min(100)
          .default(CLASSIFIER_DEFAULTS.timeout_ms),
        classifier_max_chars: z
          .number()
          .int()
          .min(200)
          .default(CLASSIFIER_DEFAULTS.max_chars),
        baseline: z.string().min(1).optional(),
        daily_cap_usd: z.number().nonnegative().nullable().default(null),
        min_confidence: z.number().min(0).max(1).default(0.7),
        signals: z.boolean().default(true),
        explore: z.number().min(0).max(1).default(0.2),
        explore_max_ratio: z.number().min(1).default(5),
        ladder: z.boolean().default(false),
        lambda: z.number().nonnegative().default(10),
        judge_max_chars: z.number().int().min(500).default(6000),
        read_agent: z.string().min(1).optional(),
        tool_worker: z.string().min(1).optional(),
        max_tool_rounds: z.number().int().min(1).default(6),
        tool_result_max_chars: z.number().int().min(500).default(4000),
        jev: z
          .object({
            key: z.string().min(1),
            model: z.string().min(1).default("jev-1.14.0"),
            url: z
              .string()
              .url()
              .default("https://api.typesafe.ai/v1/systemone"),
            timeout_ms: z.number().int().min(100).default(1000),
            max_chars: z.number().int().min(50).default(6000),
            context_turns: z.number().int().min(0).default(4),
            context_chars: z.number().int().min(50).default(400),
            price_in_per_mtok: z.number().nonnegative().default(0.042),
            small_p: z.number().min(0).max(1).default(0.6),
            min_confidence: z.number().min(0).max(1).default(0.5),
            strong_p: z.number().min(0).max(1).default(0.35),
            opener_p: z.number().min(0).max(1).default(0.7),
            turn_checks: z.boolean().default(true),
          })
          .optional(),
      })
      .default({}),
    tools: z
      .object({
        reach: z
          .object({
            enabled: z.boolean().default(false),
            command: z.string().min(1).default("agent-reach"),
            timeout_s: z.number().int().min(1).default(60),
            max_chars: z.number().int().min(100).default(20000),
            concurrency: z.number().int().min(1).max(32).default(4),
          })
          .default({}),
        cookbook: z
          .object({
            enabled: z.boolean().default(false),
            db: z.string().min(1).default("~/commons-data/cookbook.db"),
            max_chars: z.number().int().min(100).default(20000),
          })
          .default({}),
      })
      .default({}),
    guardrails: z
      .object({
        enabled: z.boolean().default(false),
        judge_model: z.string().min(1).nullable().default(null),
        allow_free_judge: z.boolean().default(false),
        models: z.array(z.string().min(1)).default([]),
        max_usd_per_scan: z.number().positive().default(2),
        max_output_tokens: z.number().int().positive().default(300),
        concurrency: z.number().int().min(1).max(8).default(2),
        data_dir: z.string().min(1).default("~/.commons/guardrails"),
      })
      .default({}),
  })
  .superRefine((c, ctx) => {
    const bad = (path: (string | number)[], name: string) =>
      ctx.addIssue({
        code: "custom",
        path,
        message: `${name} is not a provider`,
      });
    c.models.forEach(
      (m, i) =>
        m.provider in c.providers || bad(["models", i, "provider"], m.provider),
    );
    c.models.forEach((m, i) => {
      const prefix = c.providers[m.provider]?.block?.find((b) =>
        m.name.startsWith(b),
      );
      if (prefix)
        ctx.addIssue({
          code: "custom",
          path: ["models", i, "name"],
          message: `${m.name} is blocked on ${m.provider} (block: ${prefix})`,
        });
      if ((m.family === undefined) !== (m.rung === undefined))
        ctx.addIssue({
          code: "custom",
          path: ["models", i],
          message: `model ${m.name}: family and rung go together`,
        });
    });
    for (const [kind, name] of Object.entries(c.defaults))
      if (name && !(name in c.providers)) bad(["defaults", kind], name);
    for (const [name, a] of Object.entries(c.aliases))
      if (a.model && !c.models.some((m) => m.name === a.model))
        ctx.addIssue({
          code: "custom",
          path: ["aliases", name],
          message: `no catalog model named ${a.model}`,
        });
    if (
      c.measure.review_model &&
      !c.models.some((m) => m.name === c.measure.review_model)
    )
      ctx.addIssue({
        code: "custom",
        path: ["measure", "review_model"],
        message: `no catalog model named ${c.measure.review_model}`,
      });
    if (
      c.routing.tool_worker &&
      !c.models.some((m) => m.name === c.routing.tool_worker)
    )
      ctx.addIssue({
        code: "custom",
        path: ["routing", "tool_worker"],
        message: `no catalog model named ${c.routing.tool_worker}`,
      });
    const { memory } = c;
    const fast = c.models.find((m) => m.tier === "fast")?.name;
    for (const field of ["judge_model", "reflection_model"] as const) {
      const name = memory[field];
      if (name && !c.models.some((m) => m.name === name))
        ctx.addIssue({
          code: "custom",
          path: ["memory", field],
          message: `no catalog model named ${name}`,
        });
    }
    // An M1 config with no fast model and no memory block still loads, with memory off; only an explicit `enabled: true` is an error.
    memory.enabled ??= !!(fast || memory.judge_model);
    if (!memory.judge_model && memory.enabled && !fast)
      ctx.addIssue({
        code: "custom",
        path: ["memory", "judge_model"],
        message: "no catalog model with tier fast; set it or disable memory",
      });
    memory.judge_model ??= fast ?? "";
    memory.reflection_model ??= fast ?? memory.judge_model;
    try {
      new Intl.DateTimeFormat("en", { timeZone: c.timezone });
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["timezone"],
        message: `${c.timezone} is not an IANA time zone`,
      });
    }
    const e = memory.embedding?.provider;
    if (e && !(e in c.providers)) bad(["memory", "embedding", "provider"], e);
    else if (e && c.providers[e]!.kind !== "openai")
      ctx.addIssue({
        code: "custom",
        path: ["memory", "embedding", "provider"],
        message: `${e} is not kind openai`,
      });
  });

const dotted = (path: (string | number)[]) =>
  path
    .map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${p}` : p))
    .join("");

/** Replaces $NAME in every string with env[NAME]; drops nulls so zod defaults apply to empty yaml sections. */
function expand(
  v: unknown,
  env: NodeJS.ProcessEnv,
  path: string,
  allowMissing: boolean,
): unknown {
  if (v == null) return undefined;
  if (typeof v === "string")
    return v.replace(/\$([A-Za-z_]\w*)/g, (_, name: string) => {
      const value = env[name];
      if (!value && !allowMissing)
        throw new ConfigError(`${path}: $${name} is not set`);
      return value ?? "";
    });
  if (Array.isArray(v))
    return v.map((x, i) => expand(x, env, `${path}[${i}]`, allowMissing));
  if (typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        expand(x, env, path ? `${path}.${k}` : k, allowMissing),
      ]),
    );
  return v;
}

/** `~` or `~/…` is the home folder (data_dir, backup.dir). */
const home = (p: string) =>
  p === "~" || /^~[\\/]/.test(p) ? join(homedir(), p.slice(2)) : p;

/** `allowMissingKeys` leaves an unset `$NAME` as "" (read-only commands that never call a provider). */
export function loadConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { allowMissingKeys?: boolean } = {},
): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    throw new ConfigError(`commons.yaml: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new ConfigError("commons.yaml: top level must be a mapping");
  const result = schema.safeParse(
    expand(raw, env, "", opts.allowMissingKeys === true),
  );
  if (!result.success)
    throw new ConfigError(
      result.error.issues
        .map((i) => `${dotted(i.path)}: ${i.message}`)
        .join("\n"),
    );
  const config = result.data as Config; // superRefine filled memory.judge_model and reflection_model
  for (const kind of KINDS)
    config.defaults[kind] ??= Object.keys(config.providers).find(
      (n) => config.providers[n].kind === kind,
    );
  config.data_dir = home(config.data_dir);
  if (config.backup?.dir) config.backup.dir = home(config.backup.dir);
  config.tools.cookbook.db = home(config.tools.cookbook.db);
  config.guardrails!.data_dir = home(config.guardrails!.data_dir);
  // a relative baselines_dir is the config file's folder, so `serve` and the CLI find the same files from any cwd
  config.measure.baselines_dir = resolve(
    dirname(resolve(path)),
    home(config.measure.baselines_dir),
  );
  // the masker replaces every literal occurrence of a token, so a short one ("chat") would mask ordinary words; "" only from an unset $NAME in a read-only command
  for (const [name, p] of Object.entries(config.clients))
    if (p.token.length < 16 && !(opts.allowMissingKeys && p.token === ""))
      throw new ConfigError(
        `clients.${name}.token: must be at least 16 characters`,
      );
  return config;
}

/** The spec §8 example with `embedding` commented out; a provider, its models, its default line and the memory model lines are commented out unless its key is in env. */
export function defaultConfigText(env: NodeJS.ProcessEnv): string {
  const off = (v: string) => (env[v] ? "" : "# ");
  const an = off("ANTHROPIC_API_KEY"),
    oa = off("OPENAI_API_KEY"),
    or = off("OPENROUTER_API_KEY");
  const fast = !an || !or; // the catalog has a fast model only through these two providers
  return `port: 4000
data_dir: ~/.commons

providers:
  ${an}anthropic:  { kind: anthropic, key: $ANTHROPIC_API_KEY }
  ${oa}openai:     { kind: openai,    key: $OPENAI_API_KEY }
  ${or}openrouter: { kind: openai,    key: $OPENROUTER_API_KEY, url: https://openrouter.ai/api/v1, discover: true }
  ollama:     { kind: openai,    url: http://localhost:11434/v1 }
  # openclaw: { kind: openai, key: $OPENCLAW_GATEWAY_TOKEN, url: http://127.0.0.1:18789/v1, session_user: true, strip_tools: true }   # OpenClaw's gateway (deploy/agents/openclaw): one agent session per chat; the chat UI's tools never reach the agent

models:
  ${an}- { name: claude-sonnet-5,    provider: anthropic,  tier: balanced, price: { in: 2,  out: 10, cache_read: 0.2, cache_write: 2.5 } }
  ${an}- { name: claude-haiku-4-5,   provider: anthropic,  tier: fast,     price: { in: 1,  out: 5,  cache_read: 0.1, cache_write: 1.25 } }
  ${oa}- { name: gpt-6-astra,        provider: openai,     tier: deep,     price: { in: 10, out: 50, cache_read: 1 } }
  ${or}- { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
  - { name: qwen3-coder,        provider: ollama,     tier: code,     price: { in: 0, out: 0 } }
  # - { name: openclaw/read, provider: openclaw, tier: long_context, price: { in: 0, out: 0 } }   # long_context: no route tier or alias picks it; the real cost is on the agent's own calls
  # add family: chat|code|deep and rung: 1|2|3 to a model to make it a routing.ladder candidate

aliases:
  commons-auto: { pick: balanced }      # first catalog model with that tier

defaults:                               # where an uncatalogued model name is passed through
  ${an}anthropic: anthropic
  ${or}openai: openrouter

memory:
  enabled: ${fast ? "true" : "false                   # needs a catalog model with tier fast"}
  quiet_minutes: 15
  ${an}reflection_model: claude-haiku-4-5    # any catalog name; defaults to the first \`fast\` model
  ${an}judge_model: claude-haiku-4-5
  # embedding: { provider: openai, model: text-embedding-3-small }   # optional; without it, keyword search
  max_memories_per_pass: 5
  inject_limit: 5
  inject_budget_bytes: 32768   # bytes of memory items across one conversation; a turn over it gets no new memories
  withheld_tools: [search_web, web_search_local, fetch_url, web_search, webSearch, WebSearch, WebFetch, reach_read, reach_search, reach_subtitle, dish_lookup, pantry_match, cookbook_read]   # results reflection never reads; exact names; [] to turn off
  skip_projects: []            # projects never reflected (smokes, tests), e.g. [model-trial]

spend:                    # USD per local day over every request except dashboard actions
  warn_usd: 1             # one spend.warn event a day and a red Overview line; false = off
  hard_usd: 3             # new requests refused (403 spend_cap) until "Allow more today" or tomorrow; false = no limit

backup:
  # dir: ~/commons-backups/db   # serve writes commons-<day>.db here daily; off while unset
  keep: 7

measure:
  tool_result_warn_chars: 30000   # a tool result longer than this is flagged on the Tools page and in the Inbox
  search_tools: [search_web, web_search_local]      # tool names counted as searches per turn
  baselines_dir: docs/notes/baselines   # where commons baseline writes its snapshot files; relative to this file
  # review_model: claude-sonnet-5       # catalog model for the optional paid benchmark review; off while unset
  review_max_chars: 12000

trajectory:
  store_bodies: full      # full | delta | none
  mask_secrets: true

routing:
  fallback: true          # a tier alias (pick:) tries one other model of the tier on 429, 5xx or no connection
  smart: true             # commons-auto chats (mode: chat) pick a tier from the first message; false = always the alias's pick
  classifier: deepseek/deepseek-v4-flash   # small model that sizes the first message; rules decide when it fails
  classifier_timeout_ms: 6000   # the first message of a chat waits at most this long for the classifier
  classifier_max_chars: 4000
  # baseline: z-ai/glm-5.3    # savings are measured against this model; default: what commons-auto's pick resolves to
  # read_agent: openclaw/read   # commons-auto sends a message tagged @read (or naming /projects/) to OpenClaw's read agent; never the write agent
  max_tool_rounds: 6            # circuit breaker: max tool rounds per turn before forcing final synthesis
  tool_result_max_chars: 4000   # trims oversized tool results in the active turn without breaking prompt cache
  daily_cap_usd: null     # USD a day; over it new routed chats bind fast (nothing is blocked)
  min_confidence: 0.7     # a "fast" answer below this confidence binds balanced instead
  signals: true           # a regenerate or "that's wrong" turn upgrades the chat once
  explore: 0.2            # share of new chats sent to another model of the tier, to compare models; 0 = off
  explore_max_ratio: 5    # an explored model costs at most 5x the tier's first (in + out per million tokens)
  ladder: false           # true routes commons-auto chats by family + complexity rung (models need family and rung)
  lambda: 10              # ladder table score = success - lambda x cost_usd per conversation
  judge_max_chars: 6000   # commons judge trims the middle of a transcript to this
  # jev:                    # Jev (TypeSafe) classifies ladder chats first, then the classifier above, then the rules; absent = off
  #   key: $TYPESAFE_API_KEY
  #   model: jev-1.14.0     # pinned; the answering model is logged per call
  #   url: https://api.typesafe.ai/v1/systemone
  #   timeout_ms: 1000      # then the ladder classifier, then the rules
  #   max_chars: 6000       # newest message sent to Jev
  #   context_turns: 4      # earlier user/assistant messages sent with a later turn
  #   context_chars: 400    # per earlier message
  #   price_in_per_mtok: 0.042   # output is free
  #   small_p: 0.6          # rung 1 when P(level 1) + P(level 2) >= this ...
  #   min_confidence: 0.5   # ... and the complexity confidence is at least this (else rung 2)
  #   strong_p: 0.35        # rung 3 only when P(level 5) >= this
  #   opener_p: 0.7         # first message: opener >= this binds a provisional chat/1
  #   turn_checks: true     # judge every new person turn of a bound chat

tools:
  reach:
    enabled: false          # true mounts /tools; needs agent-reach on PATH (uv tool install …; agent-reach setup)
    command: agent-reach    # or a full path
    timeout_s: 60
    max_chars: 20000        # per item text in a response
    concurrency: 4
  cookbook:
    enabled: false          # true mounts the chef tools on /tools; build the file first (docs/modules/cookbook.md)
    db: ~/commons-data/cookbook.db
    max_chars: 20000        # cookbook_read page text

guardrails:
  enabled: false            # passive sensor on new client requests
  judge_model: null         # e.g. an Ollama model name in the catalog; null = layer one only
  allow_free_judge: false
  models: []                # tier A scan list; [] = every catalog model the user's formats can reach
  max_usd_per_scan: 2       # the scan stops before the call that would pass it
  max_output_tokens: 300
  concurrency: 2
  data_dir: ~/.commons/guardrails
`;
}
