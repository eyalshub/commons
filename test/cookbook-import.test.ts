import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect } from "vitest";
import { buildCorpus, ingredientKey, parseCsv, parsePyList, parseWikibooksParse, recipeUrl, wikibooksUrl, type Page } from "../src/tools/cookbook/import.ts";

const FIX = (f: string) => join(import.meta.dirname, "..", "fixtures", "cookbook", f);
const fixturePages = (): Page[] => JSON.parse(readFileSync(FIX("pages.json"), "utf8"));
const tmpDb = () => join(mkdtempSync(join(tmpdir(), "cookbook-")), "cookbook.db");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const NOW = new Date("2026-11-17T00:00:00Z");
const build = (out = tmpDb()) => ({ out, r: buildCorpus({ recipesCsv: FIX("RAW_recipes.csv"), interactionsCsv: FIX("RAW_interactions.csv"), pages: fixturePages(), out, now: NOW }) });

test("parseCsv: quotes, doubled quotes, newline in field, CRLF", () => {
  expect(parseCsv('a,b\r\n"x, y","he said ""hi""\nok"\n')).toEqual([["a", "b"], ["x, y", 'he said "hi"\nok']]);
});

test("parsePyList: both quote kinds and an apostrophe", () => {
  expect(parsePyList(`['eggs', "baker's yeast", 'salt']`)).toEqual(["eggs", "baker's yeast", "salt"]);
  expect(parsePyList("[]")).toEqual([]);
  expect(parsePyList(`['it\\'s', 'a, b']`)).toEqual(["it's", "a, b"]);
});

test("ingredientKey: case, spaces, plurals", () => {
  expect(ingredientKey(" Large  Eggs ")).toBe("large egg");
  expect(ingredientKey("tomatoes")).toBe("tomato");
  expect(ingredientKey("molasses")).toBe(ingredientKey("Molasses"));
  expect(ingredientKey("swiss")).toBe("swiss");
});

test("recipeUrl: name words joined by -, then the id", () => {
  expect(recipeUrl(137739, "arriba   baked winter squash mexican style")).toBe("https://www.food.com/recipe/arriba-baked-winter-squash-mexican-style-137739");
});

test("buildCorpus: counts, ratings exclude 0, meta hashes, FTS finds a name", () => {
  const { out, r } = build();
  expect(r.recipes).toBe(12);
  expect(r.pages).toBe(2);
  expect(r.sha256).toEqual({ recipes: sha256(FIX("RAW_recipes.csv")), interactions: sha256(FIX("RAW_interactions.csv")) });
  const db = new DatabaseSync(out, { readOnly: true });
  try {
    expect(db.prepare("select n_ratings, avg_rating from recipes where id = ?").get(401)).toEqual({ n_ratings: 0, avg_rating: null });
    expect(db.prepare("select n_ratings, avg_rating from recipes where id = ?").get(102)).toEqual({ n_ratings: 3, avg_rating: 5 });
    expect(db.prepare("select value from meta where key = 'sha256_recipes'").get()).toEqual({ value: sha256(FIX("RAW_recipes.csv")) });
    expect(db.prepare("select value from meta where key = 'imported_at'").get()).toEqual({ value: "2026-11-17T00:00:00.000Z" });
    expect(db.prepare(`select count(*) n from recipes_fts where recipes_fts match '"shakshuka"'`).get()).toEqual({ n: 6 });
    expect(db.prepare("select key, name from recipe_ingredients where recipe_id = 202 and name like 'baker%'").get()).toEqual({ key: "baker's yeast", name: "baker's yeast" });
    expect(db.prepare("select url, revid from pages where title = 'Cookbook:Braising'").get()).toEqual({ url: "https://en.wikibooks.org/wiki/Cookbook:Braising", revid: 42 });
  } finally {
    db.close();
  }
});

test("buildCorpus: the same inputs give identical rows", () => {
  const dump = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return [db.prepare("select * from recipes order by id").all(), db.prepare("select * from recipe_ingredients order by rowid").all(), db.prepare("select * from pages order by title").all()];
    } finally {
      db.close();
    }
  };
  expect(dump(build().out)).toEqual(dump(build().out));
});

test("buildCorpus: re-running over an existing file replaces it", () => {
  const out = tmpDb();
  build(out);
  expect(build(out).r.recipes).toBe(12);
});

test("parseWikibooksParse: title, revid, text without tags or entities", () => {
  expect(parseWikibooksParse({ parse: { title: "Cookbook:Braising", revid: 42, text: { "*": "<p>Brown &amp; simmer<br/>slowly&#160;&quot;covered&quot;</p>" } } })).toEqual({ title: "Cookbook:Braising", revid: 42, text: 'Brown & simmer\nslowly "covered"' });
});

test("wikibooksUrl: spaces as _, URI-encoded", () => {
  expect(wikibooksUrl("Cookbook:Cuisine of Israel")).toBe("https://en.wikibooks.org/wiki/Cookbook:Cuisine_of_Israel");
});

test("review: ingredientKey matches ies/ches/shes/xes plurals to their singular", () => {
  expect(ingredientKey("peaches")).toBe(ingredientKey("peach"));
  expect(ingredientKey("strawberries")).toBe(ingredientKey("strawberry"));
  expect(ingredientKey("radishes")).toBe(ingredientKey("radish"));
  expect(ingredientKey("boxes")).toBe(ingredientKey("box"));
  expect(ingredientKey("cheeses")).toBe(ingredientKey("cheese"));
  expect(ingredientKey("glasses")).toBe(ingredientKey("glass"));
  expect(ingredientKey("cookies")).toBe(ingredientKey("cookie"));
  expect(ingredientKey("pies")).toBe(ingredientKey("pie"));
});

test("review: two pages with the same title keep the first instead of aborting the import", () => {
  const out = tmpDb();
  const pages = fixturePages();
  const r = buildCorpus({ recipesCsv: FIX("RAW_recipes.csv"), interactionsCsv: FIX("RAW_interactions.csv"), pages: [...pages, { ...pages[0]!, revid: 99 }], out, now: NOW });
  expect(r.pages).toBe(2);
});
