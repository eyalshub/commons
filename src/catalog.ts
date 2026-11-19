import type { Config, Family, ModelEntry, Price, Provider, Rung, Tier } from "./config.ts";
import type { Discovery } from "./discovery.ts";

export type Format = "anthropic" | "openai";
export type Resolved = {
  requested: string;
  model: string;
  providerName: string;
  provider: Provider;
  entry?: ModelEntry; // undefined for an uncatalogued passthrough
  source: "catalog" | "alias" | "passthrough";
};

/** What the catalog reads of discovered lists (M6.5); a `Discovery` or a test double. */
export type DiscoveredSource = Pick<Discovery, "models" | "find">;

export class CatalogError extends Error {
  override name = "CatalogError";
}

export class Catalog {
  private readonly config: Config;
  private readonly discovered: DiscoveredSource | undefined;
  constructor(config: Config, discovered?: DiscoveredSource) {
    this.config = config;
    this.discovered = discovered;
  }

  resolve(name: string, format: Format): Resolved {
    const { models, aliases, defaults, providers } = this.config;
    const found = (entry: ModelEntry | undefined, source: Resolved["source"]) =>
      entry && { requested: name, model: entry.name, providerName: entry.provider, provider: providers[entry.provider], entry, source };

    const direct = found(models.find((m) => m.name === name), "catalog");
    if (direct) return direct;

    const alias = aliases[name];
    if (alias) {
      // a pick prefers a model the client's format serves natively, else (anthropic clients only, D1 = A) the first of the tier, translated (D2);
      // a named model is the user's call
      const entry = alias.model
        ? models.find((m) => m.name === alias.model)
        : (models.find((m) => m.tier === alias.pick && providers[m.provider]?.kind === format) ??
          (format === "anthropic" ? models.find((m) => m.tier === alias.pick) : undefined));
      const r = found(entry, "alias");
      if (!r)
        throw new CatalogError(
          `aliases.${name}: no catalog model ${alias.model ? `named ${alias.model}` : `with tier ${alias.pick}${format === "openai" ? " for openai clients" : ""}`}`,
        );
      return r;
    }

    const providerName = defaults[format];
    if (!providerName) throw new CatalogError(`model ${name} is not in the catalog and defaults.${format} is not set`);
    this.refuseBlocked(providerName, name);
    return { requested: name, model: name, providerName, provider: providers[providerName], entry: undefined, source: "passthrough" };
  }

  /**
   * A name on a provider's own URL: an alias resolves as everywhere (C1); a catalog entry of that provider is "catalog";
   * anything else passes through to that provider, even a catalog entry of another one (the provider judges its names).
   */
  resolveIn(providerName: string, name: string, format: Format): Resolved {
    const { models, aliases, providers } = this.config;
    if (!Object.hasOwn(providers, providerName)) throw new CatalogError(`no provider named ${providerName}`);
    if (Object.hasOwn(aliases, name)) return this.resolve(name, format);
    this.refuseBlocked(providerName, name);
    const entry = models.find((m) => m.name === name && m.provider === providerName);
    return { requested: name, model: name, providerName, provider: providers[providerName]!, entry, source: entry ? "catalog" : "passthrough" };
  }

  /** A provider's `block:` prefixes (catalog entries are checked at config load; this covers passthrough names). */
  private refuseBlocked(providerName: string, name: string): void {
    const prefix = this.config.providers[providerName]?.block?.find((b) => name.startsWith(b));
    if (prefix) throw new CatalogError(`${name} is blocked on ${providerName} (block: ${prefix})`);
  }

  /** The tier when `name` is an alias with `pick` (M7 fallback: a tier alias may be swapped); undefined for a catalog name, a passthrough, or an alias with `model:`. */
  aliasPick(name: string): Tier | undefined {
    const alias = this.config.aliases[name];
    return alias && !alias.model ? alias.pick : undefined;
  }

  /**
   * The yaml catalog models of `tier` in file order, as `resolve` would give them (source "alias"): openai-format clients get openai-kind providers only;
   * with `kind`, that provider kind only (agent mode). Discovered models have no tier and are never candidates.
   */
  ofTier(tier: Tier, format: Format, kind?: Provider["kind"]): Resolved[] {
    return this.candidates((m) => m.tier === tier, format, kind);
  }

  /** Routing ladder §5.2: the yaml models with that family and rung in file order, filtered by format exactly as `ofTier`. Discovered models are never on a rung. */
  onRung(family: Family, rung: Rung, format: Format): Resolved[] {
    return this.candidates((m) => m.family === family && m.rung === rung, format);
  }

  private candidates(match: (m: ModelEntry) => boolean, format: Format, kind?: Provider["kind"]): Resolved[] {
    const { models, providers } = this.config;
    const want = kind ?? (format === "openai" ? "openai" : undefined);
    return models
      .filter((m) => match(m) && (want === undefined || providers[m.provider]?.kind === want))
      .map((m) => ({ requested: m.name, model: m.name, providerName: m.provider, provider: providers[m.provider]!, entry: m, source: "alias" as const }));
  }

  /** A provider's catalog entries in file order (the featured set), then its discovered ids not already listed, A→Z (G3). */
  providerModels(provider: string): string[] {
    const listed = this.config.models.filter((m) => m.provider === provider).map((m) => m.name);
    const seen = new Set(listed);
    const block = this.config.providers[provider]?.block ?? [];
    const rest = new Set((this.discovered?.models(provider) ?? []).map((m) => m.id).filter((id) => !seen.has(id) && !block.some((b) => id.startsWith(b))));
    return [...listed, ...[...rest].sort()];
  }

  /** A catalog entry with exactly that name (aliases and passthrough names are not entries). */
  has(model: string): boolean {
    return this.config.models.some((m) => m.name === model);
  }

  /** A `price:` in the yaml wins (G4); else the discovered price on `provider`, or on each discovering provider in config order. */
  price(model: string, provider?: string): Price | undefined {
    const own = this.config.models.find((m) => m.name === model)?.price;
    if (own || !this.discovered) return own;
    const { providers } = this.config;
    const names = provider === undefined ? Object.keys(providers).filter((n) => providers[n]!.discover) : [provider];
    for (const p of names) {
      const found = this.discovered.find(p, model);
      if (found && Object.keys(found.price).length) return found.price; // {} would freeze an empty price into a run snapshot
    }
    return undefined;
  }

  /** The model takes image input, per a discovering provider's list; unknown (no discovery, not listed) → false. */
  sees(model: string): boolean {
    const { providers } = this.config;
    return Object.keys(providers).some((p) => providers[p]!.discover && this.discovered?.find(p, model)?.vision === true);
  }

  /**
   * The yaml models that take image input for this format, best first, each in file order. Ladder off: `tier`'s first, then the rest; over the
   * cap (`capped`) `tier`'s only. Ladder on: ladder models only (never the judge or another model without family + rung): with `family` and
   * `rung`, that family's first rung from `rung` up (`rung` only when capped); without them, the ladder models of `tier`.
   */
  seeing(format: Format, at: { tier?: Tier; family?: Family; rung?: Rung; capped?: boolean }): Resolved[] {
    const all = this.candidates((m) => this.sees(m.name), format);
    if (!this.config.routing.ladder) return [...all.filter((r) => r.entry?.tier === at.tier), ...(at.capped ? [] : all.filter((r) => r.entry?.tier !== at.tier))];
    if (!at.family || !at.rung) return all.filter((r) => r.entry?.family && r.entry.rung && r.entry.tier === at.tier);
    for (let rung = at.rung; rung <= (at.capped ? at.rung : 3); rung++) {
      const pool = all.filter((r) => r.entry?.family === at.family && r.entry?.rung === rung);
      if (pool.length) return pool;
    }
    return [];
  }

  /** A configured provider by name (the embedding provider is named, not resolved through a model). */
  provider(name: string): Provider | undefined {
    return this.config.providers[name];
  }
}
