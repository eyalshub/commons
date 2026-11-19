import { z } from "zod";
import { op } from "../openapi.ts";
import type { Cookbook } from "./cookbook.ts";

/** The chef's cookbook tools: dish_lookup, pantry_match, cookbook_read. Input schemas, OpenAPI paths and the one-call dispatch. */
export const COOKBOOK_TOOLS = ["dish_lookup", "pantry_match", "cookbook_read"] as const;
export type CookbookTool = (typeof COOKBOOK_TOOLS)[number];

export const COOKBOOK_SCHEMAS = {
  dish_lookup: z.object({ dish: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(10).default(5) }),
  pantry_match: z.object({ ingredients: z.array(z.string().trim().min(1).max(60)).min(1).max(30), max_missing: z.number().int().min(0).max(5).default(2), limit: z.number().int().min(1).max(10).default(5) }),
  cookbook_read: z.object({ topic: z.string().trim().min(1).max(200) }),
};

export const COOKBOOK_DESCRIPTION = "A local cookbook corpus (Food.com recipes, Wikibooks Cookbook pages) where every fact cites its source.";
const COOKBOOK_RESPONSE = "found: false when the corpus has nothing (say so; do not guess). Otherwise the facts, each with cite {source, url}, and corpus {imported_at, recipes, pages}.";

/** The OpenAPI paths of the three cookbook tools. */
export function cookbookPaths(): Record<string, unknown> {
  return {
    "/dish_lookup": op(
      "dish_lookup",
      "Facts about one dish from 231k Food.com recipes: base ingredients by how many versions use them, improvements found in top-rated versions, and distinct versions with steps. English dish name. Every item cites its recipe URL; quote the cite.",
      {
        dish: { type: "string", minLength: 1, maxLength: 200, description: "The dish name in English, e.g. shakshuka." },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "How many distinct versions." },
      },
      ["dish"],
      COOKBOOK_RESPONSE,
    ),
    "/pantry_match": op(
      "pantry_match",
      "Recipes the user can cook from these ingredients (English), fewest missing first. Salt, pepper, water, oil, butter, sugar and flour count as at home. unknown_ingredients lists words the corpus never uses.",
      {
        ingredients: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 60 }, description: "What is at home, in English, one ingredient per item." },
        max_missing: { type: "integer", minimum: 0, maximum: 5, default: 2, description: "How many ingredients a recipe may need beyond these." },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "How many recipes." },
      },
      ["ingredients"],
      COOKBOOK_RESPONSE,
    ),
    "/cookbook_read": op(
      "cookbook_read",
      "A Wikibooks Cookbook page on a cooking technique or a cuisine (English), with its URL, revision and license (CC BY-SA 4.0: attribute Wikibooks).",
      { topic: { type: "string", minLength: 1, maxLength: 200, description: "A technique or cuisine in English, e.g. braising, cuisine of Italy." } },
      ["topic"],
      COOKBOOK_RESPONSE,
    ),
  };
}

/** One cookbook query: synchronous SQLite reads, so no slot or timeout; an unopenable corpus is 503. */
export function cookbookCall(cb: Cookbook | Error, tool: CookbookTool, input: Record<string, unknown>): { status: number; body: unknown } {
  if (cb instanceof Error) return { status: 503, body: { error: cb.message } };
  try {
    const i = input as never;
    return { status: 200, body: tool === "dish_lookup" ? cb.dishLookup(i) : tool === "pantry_match" ? cb.pantryMatch(i) : cb.cookbookRead(i) };
  } catch (e) {
    return { status: 500, body: { error: (e instanceof Error ? e.message : String(e)).slice(0, 500) } };
  }
}

/** The probe line of the cookbook, or none when it is not configured. */
export function cookbookProbe(cb: Cookbook | Error | undefined): string | null {
  if (cb instanceof Error) return `tools: cookbook NOT found (${cb.message})`;
  if (!cb) return null;
  const i = cb.info();
  return `tools: cookbook ${i.recipes} recipes, ${i.pages} pages (imported ${i.imported_at.slice(0, 10)})`;
}
