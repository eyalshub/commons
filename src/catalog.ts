import type { Config, ModelEntry, Price, Provider } from "./config.ts";

export type Format = "anthropic" | "openai";
export type Resolved = {
  requested: string;
  model: string;
  providerName: string;
  provider: Provider;
  entry?: ModelEntry; // undefined for an uncatalogued passthrough
  source: "catalog" | "alias" | "passthrough";
};

export class CatalogError extends Error {
  override name = "CatalogError";
}

export class Catalog {
  private readonly config: Config;
  constructor(config: Config) {
    this.config = config;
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
    return { requested: name, model: name, providerName, provider: providers[providerName], entry: undefined, source: "passthrough" };
  }

  /** A catalog entry with exactly that name (aliases and passthrough names are not entries). */
  has(model: string): boolean {
    return this.config.models.some((m) => m.name === model);
  }

  price(model: string): Price | undefined {
    return this.config.models.find((m) => m.name === model)?.price;
  }

  /** A configured provider by name (the embedding provider is named, not resolved through a model). */
  provider(name: string): Provider | undefined {
    return this.config.providers[name];
  }
}
