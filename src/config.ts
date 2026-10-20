import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export type Tier = "fast" | "balanced" | "code" | "deep" | "long_context";
export type Price = { in?: number; out?: number; cache_read?: number; cache_write?: number };
export type Provider = { kind: "anthropic" | "openai"; key?: string; url?: string };
export type ModelEntry = { name: string; provider: string; tier: Tier; price?: Price };
export type Config = {
  port: number;
  data_dir: string;
  providers: Record<string, Provider>;
  models: ModelEntry[];
  aliases: Record<string, { pick?: Tier; model?: string }>;
  defaults: { anthropic?: string; openai?: string };
  trajectory: { store_bodies: "full" | "delta" | "none"; mask_secrets: boolean };
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TIERS = ["fast", "balanced", "code", "deep", "long_context"] as const;
const KINDS = ["anthropic", "openai"] as const;

const schema = z
  .object({
    port: z.number().int().default(4000),
    data_dir: z.string().default("~/.commons"),
    providers: z.record(z.object({ kind: z.enum(KINDS), key: z.string().optional(), url: z.string().optional() })),
    models: z
      .array(
        z.object({
          name: z.string(),
          provider: z.string(),
          tier: z.enum(TIERS),
          price: z
            .object({ in: z.number(), out: z.number(), cache_read: z.number(), cache_write: z.number() })
            .partial()
            .optional(),
        }),
      )
      .default([]),
    aliases: z
      .record(
        z
          .object({ pick: z.enum(TIERS).optional(), model: z.string().optional() })
          .refine((a) => a.pick || a.model, "needs pick or model")
          .refine((a) => !(a.pick && a.model), "pick or model, not both"),
      )
      .default({}),
    defaults: z.object({ anthropic: z.string().optional(), openai: z.string().optional() }).default({}),
    trajectory: z
      .object({ store_bodies: z.enum(["full", "delta", "none"]).default("full"), mask_secrets: z.boolean().default(true) })
      .default({}),
  })
  .superRefine((c, ctx) => {
    const bad = (path: (string | number)[], name: string) =>
      ctx.addIssue({ code: "custom", path, message: `${name} is not a provider` });
    c.models.forEach((m, i) => m.provider in c.providers || bad(["models", i, "provider"], m.provider));
    for (const [kind, name] of Object.entries(c.defaults)) if (name && !(name in c.providers)) bad(["defaults", kind], name);
    for (const [name, a] of Object.entries(c.aliases))
      if (a.model && !c.models.some((m) => m.name === a.model))
        ctx.addIssue({ code: "custom", path: ["aliases", name], message: `no catalog model named ${a.model}` });
  });

const dotted = (path: (string | number)[]) =>
  path.map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${p}` : p)).join("");

/** Replaces $NAME in every string with env[NAME]; drops nulls so zod defaults apply to empty yaml sections. */
function expand(v: unknown, env: NodeJS.ProcessEnv, path: string, allowMissing: boolean): unknown {
  if (v == null) return undefined;
  if (typeof v === "string")
    return v.replace(/\$([A-Za-z_]\w*)/g, (_, name: string) => {
      const value = env[name];
      if (!value && !allowMissing) throw new ConfigError(`${path}: $${name} is not set`);
      return value ?? "";
    });
  if (Array.isArray(v)) return v.map((x, i) => expand(x, env, `${path}[${i}]`, allowMissing));
  if (typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x, env, path ? `${path}.${k}` : k, allowMissing)]));
  return v;
}

/** `allowMissingKeys` leaves an unset `$NAME` as "" (read-only commands that never call a provider). */
export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env, opts: { allowMissingKeys?: boolean } = {}): Config {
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
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("commons.yaml: top level must be a mapping");
  const result = schema.safeParse(expand(raw, env, "", opts.allowMissingKeys === true));
  if (!result.success)
    throw new ConfigError(result.error.issues.map((i) => `${dotted(i.path)}: ${i.message}`).join("\n"));
  const config: Config = result.data;
  for (const kind of KINDS)
    config.defaults[kind] ??= Object.keys(config.providers).find((n) => config.providers[n].kind === kind);
  if (config.data_dir === "~" || /^~[\\/]/.test(config.data_dir))
    config.data_dir = join(homedir(), config.data_dir.slice(2));
  return config;
}

/** The spec §8 example without the memory block; a provider, its models and its default line are commented out unless its key is in env. */
export function defaultConfigText(env: NodeJS.ProcessEnv): string {
  const off = (v: string) => (env[v] ? "" : "# ");
  const an = off("ANTHROPIC_API_KEY"), oa = off("OPENAI_API_KEY"), or = off("OPENROUTER_API_KEY");
  return `port: 4000
data_dir: ~/.commons

providers:
  ${an}anthropic:  { kind: anthropic, key: $ANTHROPIC_API_KEY }
  ${oa}openai:     { kind: openai,    key: $OPENAI_API_KEY }
  ${or}openrouter: { kind: openai,    key: $OPENROUTER_API_KEY, url: https://openrouter.ai/api/v1 }
  ollama:     { kind: openai,    url: http://localhost:11434/v1 }

models:
  ${an}- { name: claude-sonnet-5,    provider: anthropic,  tier: balanced, price: { in: 2,  out: 10, cache_read: 0.2, cache_write: 2.5 } }
  ${an}- { name: claude-haiku-4-5,   provider: anthropic,  tier: fast,     price: { in: 1,  out: 5,  cache_read: 0.1, cache_write: 1.25 } }
  ${oa}- { name: gpt-6-astra,        provider: openai,     tier: deep,     price: { in: 10, out: 50, cache_read: 1 } }
  ${or}- { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
  - { name: qwen3-coder,        provider: ollama,     tier: code,     price: { in: 0, out: 0 } }

aliases:
  commons-auto: { pick: balanced }      # first catalog model with that tier

defaults:                               # where an uncatalogued model name is passed through
  ${an}anthropic: anthropic
  ${or}openai: openrouter

trajectory:
  store_bodies: full      # full | delta | none
  mask_secrets: true
`;
}
