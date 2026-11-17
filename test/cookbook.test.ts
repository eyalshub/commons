import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test, expect } from "vitest";
import { buildCorpus, ingredientKey, recipeUrl } from "../src/cookbook-import.ts";
import { openCookbook, type Cookbook } from "../src/cookbook.ts";

const FIX = (f: string) => join(import.meta.dirname, "..", "fixtures", "cookbook", f);
let cb: Cookbook & { close(): void };
const CORPUS = { imported_at: "2026-11-17T00:00:00.000Z", recipes: 12, pages: 2 };

beforeAll(() => {
  const out = join(mkdtempSync(join(tmpdir(), "cookbook-q-")), "cookbook.db");
  buildCorpus({ recipesCsv: FIX("RAW_recipes.csv"), interactionsCsv: FIX("RAW_interactions.csv"), pages: JSON.parse(readFileSync(FIX("pages.json"), "utf8")), out, now: new Date("2026-11-17T00:00:00Z") });
  cb = openCookbook(out, 60);
});
afterAll(() => cb.close());

type Dish = { found: true; versions_considered: number; low_confidence: boolean; top_rated_considered: number; base: { ingredient: string; count: number; of: number; share: number }[]; improvements: { ingredient: string; top_share: number; all_share: number; count_top: number; of_top: number }[]; versions: { name: string; avg_rating: number | null; n_ratings: number; ingredients: string[]; steps: string[]; cite: unknown }[]; corpus: unknown };

test("dishLookup: base from the 6 shakshuka versions, cumin, feta and parsley as improvements, low_confidence", () => {
  const r = cb.dishLookup({ dish: "Shakshuka", limit: 5 }) as Dish;
  expect(r.found).toBe(true);
  expect(r.versions_considered).toBe(6);
  expect(r.low_confidence).toBe(true);
  expect(r.top_rated_considered).toBe(2);
  expect(r.base).toEqual([
    { ingredient: "eggs", count: 6, of: 6, share: 1 },
    { ingredient: "onion", count: 6, of: 6, share: 1 },
    { ingredient: "tomatoes", count: 6, of: 6, share: 1 },
  ]);
  expect(r.improvements).toEqual([
    { ingredient: "cumin", top_share: 1, all_share: 0.33, count_top: 2, of_top: 2 },
    { ingredient: "feta", top_share: 1, all_share: 0.33, count_top: 2, of_top: 2 },
    { ingredient: "parsley", top_share: 0.5, all_share: 0.17, count_top: 1, of_top: 2 },
  ]);
  expect(r.versions[0]!.cite).toEqual({ source: "food.com", id: 101, url: recipeUrl(101, "classic shakshuka") });
  expect(r.versions[0]).toMatchObject({ name: "classic shakshuka", avg_rating: 5, n_ratings: 3 });
  expect(r.corpus).toEqual(CORPUS);
});

test("dishLookup: versions differ (Jaccard < 0.7), respect limit, and the same call twice is deep-equal", () => {
  const r = cb.dishLookup({ dish: "shakshuka", limit: 5 }) as Dish;
  const sets = r.versions.map((v) => new Set(v.ingredients.map(ingredientKey)));
  for (let i = 0; i < sets.length; i++)
    for (let j = i + 1; j < sets.length; j++) {
      const inter = [...sets[i]!].filter((x) => sets[j]!.has(x)).length;
      expect(inter / new Set([...sets[i]!, ...sets[j]!]).size).toBeLessThan(0.7);
    }
  expect(r.versions.map((v) => (v.cite as { id: number }).id)).toEqual([101, 105, 104]);
  expect(r.versions.map((v) => v.cite)).not.toContainEqual(expect.objectContaining({ id: 102 })); // 102 is 101 plus parsley
  expect((cb.dishLookup({ dish: "shakshuka", limit: 1 }) as Dish).versions).toHaveLength(1);
  expect(cb.dishLookup({ dish: "shakshuka", limit: 5 })).toEqual(r);
});

test("dishLookup: no match → { found: false, corpus } only", () => {
  expect(cb.dishLookup({ dish: "zzz", limit: 5 })).toEqual({ found: false, corpus: CORPUS });
});

test("dishLookup: FTS syntax in the input never throws", () => {
  for (const d of ['"', "egg*", "-tomato", "a OR b", "NEAR(", "shakshuka)", "^", "''"]) expect(() => cb.dishLookup({ dish: d, limit: 5 })).not.toThrow();
});

test("pantryMatch: Egg + tomatoes match eggs + tomato; staples never missing; zaatar unknown", () => {
  const r = cb.pantryMatch({ ingredients: ["Egg", "tomatoes", "zaatar"], max_missing: 0, limit: 5 }) as { found: true; unknown_ingredients: string[]; recipes: { cite: { id: number }; missing: string[]; used: string[] }[]; corpus: unknown };
  expect(r.unknown_ingredients).toEqual(["zaatar"]);
  expect(r.recipes.map((x) => x.cite.id)).toEqual([301, 302]);
  expect(r.recipes[0]).toMatchObject({ missing: [], used: ["eggs", "tomatoes"] });
  expect(r.corpus).toEqual(CORPUS);
});

test("pantryMatch: max_missing 1 adds thin pancakes (milk, rated) then plain shakshuka (onion, unrated) after the full matches", () => {
  const r = cb.pantryMatch({ ingredients: ["eggs", "tomato"], max_missing: 1, limit: 5 }) as { recipes: { cite: { id: number }; missing: string[] }[] };
  expect(r.recipes.map((x) => x.cite.id)).toEqual([301, 302, 203, 106]);
  expect(r.recipes[2]!.missing).toEqual(["milk"]);
  expect(r.recipes[3]!.missing).toEqual(["onion"]);
});

test("pantryMatch: nothing usable → found false", () => {
  expect(cb.pantryMatch({ ingredients: ["zaatar"], max_missing: 2, limit: 5 })).toEqual({ found: false, unknown_ingredients: ["zaatar"], corpus: CORPUS });
});

test("cookbookRead: braise finds Braising with revid, license, cut text and other titles", () => {
  const r = cb.cookbookRead({ topic: "braise" }) as { found: true; title: string; kind: string; text: string; truncated: boolean; other_titles: string[]; cite: unknown };
  expect(r).toMatchObject({ found: true, title: "Cookbook:Braising", kind: "technique", truncated: true, other_titles: [] });
  expect(r.text).toHaveLength(60);
  expect(r.cite).toEqual({ source: "wikibooks", title: "Cookbook:Braising", url: "https://en.wikibooks.org/wiki/Cookbook:Braising", revid: 42, license: "CC BY-SA 4.0" });
});

test("cookbookRead: a word in the text finds the page; nothing → found false", () => {
  expect(cb.cookbookRead({ topic: "israeli cuisine" })).toMatchObject({ title: "Cookbook:Cuisine of Israel", kind: "cuisine" });
  expect(cb.cookbookRead({ topic: "sous vide" })).toEqual({ found: false, corpus: CORPUS });
});

test("openCookbook: a missing file throws 'cookbook not found: <path>'", () => {
  expect(() => openCookbook(join(tmpdir(), "no-such-cookbook.db"), 100)).toThrow(/^cookbook not found: /);
});

test("review: staples alone never drive pantry candidates → found false", () => {
  expect(cb.pantryMatch({ ingredients: ["salt", "olive oil"], max_missing: 2, limit: 5 })).toEqual({ found: false, unknown_ingredients: [], corpus: CORPUS });
});

test("review: pantryMatch reports per word how many recipes use its key", () => {
  const r = cb.pantryMatch({ ingredients: ["eggs", "tomato"], max_missing: 0, limit: 5 }) as { coverage: { ingredient: string; recipes: number }[] };
  expect(r.coverage).toEqual([{ ingredient: "eggs", recipes: 11 }, { ingredient: "tomato", recipes: 8 }]);
});

test("review: cookbookRead needs every word for match 'all'; otherwise it says 'partial' with the matched words", () => {
  expect(cb.cookbookRead({ topic: "braising" })).toMatchObject({ match: "all" });
  expect(cb.cookbookRead({ topic: "cuisine of nowhere" })).toMatchObject({ found: true, match: "partial", matched_terms: ["cuisine", "of"] });
});
