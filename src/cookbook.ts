import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ingredientKey, recipeUrl } from "./cookbook-import.ts";

/**
 * The cookbook queries (chef spec §5.2, §5.4): read-only over the corpus `buildCorpus` wrote.
 * Every item cites its source, every number carries its denominator, and nothing found is `found: false`.
 */
export type CorpusInfo = { imported_at: string; recipes: number; pages: number };
export type Cookbook = {
  dishLookup(i: { dish: string; limit: number }): unknown;
  pantryMatch(i: { ingredients: string[]; max_missing: number; limit: number }): unknown;
  cookbookRead(i: { topic: string }): unknown;
  info(): CorpusInfo;
  close(): void;
};

const MAX_MATCHES = 500;
const BASE_SHARE = 0.5;
const TOP_RATING = 4.5;
const TOP_MIN_RATINGS = 3;
const IMPROVEMENT_GAIN = 0.15;
const DISTINCT_JACCARD = 0.7;
const LOW_CONFIDENCE_BELOW = 10;
const STAPLES = ["salt", "pepper", "black pepper", "water", "oil", "vegetable oil", "olive oil", "butter", "sugar", "flour", "all-purpose flour"].map(ingredientKey);
const LICENSE = "CC BY-SA 4.0";

type Recipe = { id: number; name: string; minutes: number | null; ingredients_json: string; steps_json: string; n_ratings: number; avg_rating: number | null };

const r2 = (x: number) => Math.round(x * 100) / 100;
/** Words only, each quoted, so no FTS5 operator or syntax from the user ever reaches MATCH. */
const terms = (s: string) => s.replace(/[^\p{L}\p{N}' ]+/gu, " ").split(" ").filter((t) => /[\p{L}\p{N}]/u.test(t)).map((t) => `"${t}"`);
const byRating = (a: Recipe, b: Recipe) => (a.avg_rating === null) !== (b.avg_rating === null) ? (a.avg_rating === null ? 1 : -1) : (b.avg_rating ?? 0) - (a.avg_rating ?? 0) || b.n_ratings - a.n_ratings || a.id - b.id;
const cite = (r: Recipe) => ({ source: "food.com", id: r.id, url: recipeUrl(r.id, r.name) });

export function openCookbook(path: string, maxChars: number): Cookbook {
  if (!existsSync(path)) throw new Error(`cookbook not found: ${path}`);
  const db = new DatabaseSync(path, { readOnly: true });
  // a file built before the covering (recipe_id, key) index makes pantry take seconds on serve's thread
  if (db.prepare("select name from pragma_index_info('recipe_ingredients_recipe')").all().length < 2) {
    db.close();
    throw new Error(`cookbook built before the (recipe_id, key) index: rebuild it with scripts/import-cookbook.ts build: ${path}`);
  }
  const meta = Object.fromEntries((db.prepare("select key, value from meta").all() as { key: string; value: string }[]).map((m) => [m.key, m.value]));
  const corpus: CorpusInfo = { imported_at: meta.imported_at ?? "", recipes: Number(meta.recipes), pages: Number(meta.pages) };

  const qDish = db.prepare(`select r.id, r.name, r.minutes, r.ingredients_json, r.steps_json, r.n_ratings, r.avg_rating from recipes_fts f join recipes r on r.id = f.rowid where recipes_fts match ? order by f.rank, r.id limit ${MAX_MATCHES}`);
  const qIngredients = db.prepare("select recipe_id, key, name from recipe_ingredients where recipe_id in (select value from json_each(?))");
  const qCoverage = db.prepare("select count(*) as n from recipe_ingredients where key = ?");
  // candidates: recipes using at least ?6 of the non-staple pantry keys (index-only on (key, recipe_id)); most pantry keys used first (staples count, as in the returned `used`), then fewest missing
  const qPantry = db.prepare(`
    with c as (
      select recipe_id from recipe_ingredients
      where key in (select value from json_each(?5)) group by recipe_id having count(*) >= ?6
    ), m as (
      select ri.recipe_id,
        sum(case when ri.key in (select value from json_each(?1)) then 1 else 0 end) as used,
        sum(case when ri.key in (select value from json_each(?1)) or ri.key in (select value from json_each(?2)) then 0 else 1 end) as missing
      from recipe_ingredients ri join c on c.recipe_id = ri.recipe_id
      group by ri.recipe_id having missing <= ?3
    )
    select r.id, r.name, r.minutes, r.ingredients_json, r.steps_json, r.n_ratings, r.avg_rating from m join recipes r on r.id = m.recipe_id
    order by m.used desc, m.missing, r.avg_rating is null, r.avg_rating desc, r.n_ratings desc, r.id limit ?4`);
  const qPageHas = db.prepare("select 1 from pages_fts where rowid = (select rowid from pages where title = ?) and pages_fts match ?");
  const qPage = db.prepare("select p.title, p.kind, p.url, p.revid, p.text from pages_fts f join pages p on p.rowid = f.rowid where pages_fts match ? order by bm25(pages_fts, 10.0, 1.0), p.title limit 4");
  type PageRow = { title: string; kind: string; url: string; revid: number; text: string };

  const notFound = { found: false as const, corpus };

  return {
    info: () => corpus,
    close: () => db.close(),

    dishLookup({ dish, limit }) {
      const t = terms(dish);
      if (!t.length) return notFound;
      const matches = qDish.all(t.join(" ")) as Recipe[];
      if (!matches.length) return notFound;
      const keys = new Map<number, Set<string>>();
      const names = new Map<string, Map<string, number>>(); // key → spelling → count, to show the most used spelling
      for (const row of qIngredients.all(JSON.stringify(matches.map((m) => m.id))) as { recipe_id: number; key: string; name: string }[]) {
        (keys.get(row.recipe_id) ?? keys.set(row.recipe_id, new Set()).get(row.recipe_id)!).add(row.key);
        const n = names.get(row.key) ?? names.set(row.key, new Map()).get(row.key)!;
        n.set(row.name, (n.get(row.name) ?? 0) + 1);
      }
      const display = (key: string) => [...names.get(key)!].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
      const countIn = (set: Recipe[]) => {
        const c = new Map<string, number>();
        for (const m of set) for (const k of keys.get(m.id) ?? []) c.set(k, (c.get(k) ?? 0) + 1);
        return c;
      };
      const all = countIn(matches);
      const of = matches.length;
      const base = [...all].filter(([, n]) => n / of >= BASE_SHARE).map(([k, n]) => ({ key: k, ingredient: display(k), count: n, of, share: r2(n / of) }));
      base.sort((a, b) => b.count - a.count || (a.ingredient < b.ingredient ? -1 : 1));
      const baseKeys = new Set(base.map((b) => b.key));
      const top = matches.filter((m) => m.avg_rating !== null && m.avg_rating >= TOP_RATING && m.n_ratings >= TOP_MIN_RATINGS);
      const improvements = [...countIn(top)]
        .filter(([k, n]) => !baseKeys.has(k) && n / top.length - all.get(k)! / of >= IMPROVEMENT_GAIN)
        .map(([k, n]) => ({ ingredient: display(k), top_share: r2(n / top.length), all_share: r2(all.get(k)! / of), count_top: n, of_top: top.length }))
        .sort((a, b) => b.count_top - a.count_top || (a.ingredient < b.ingredient ? -1 : 1));
      const kept: Recipe[] = [];
      for (const m of [...matches].sort(byRating)) {
        if (kept.length >= limit) break;
        const a = keys.get(m.id) ?? new Set<string>();
        const distinct = kept.every((k) => {
          const b = keys.get(k.id) ?? new Set<string>();
          const inter = [...a].filter((x) => b.has(x)).length;
          return inter / (a.size + b.size - inter || 1) < DISTINCT_JACCARD;
        });
        if (distinct) kept.push(m);
      }
      return {
        found: true,
        query: dish,
        versions_considered: of,
        low_confidence: of < LOW_CONFIDENCE_BELOW,
        top_rated_considered: top.length,
        base: base.map(({ key: _, ...b }) => b),
        improvements,
        versions: kept.map((m) => ({ name: m.name, avg_rating: m.avg_rating === null ? null : r2(m.avg_rating), n_ratings: m.n_ratings, minutes: m.minutes, ingredients: JSON.parse(m.ingredients_json) as string[], steps: JSON.parse(m.steps_json) as string[], cite: cite(m) })),
        corpus,
      };
    },

    pantryMatch({ ingredients, max_missing, limit }) {
      const unknown: string[] = [];
      const known = new Set<string>();
      const uses = new Map<string, number>(); // key → recipes using it
      const coverage: { ingredient: string; recipes: number }[] = []; // how much of the corpus each word reaches: thin coverage is visible
      for (const i of ingredients) {
        const k = ingredientKey(i);
        if (!k || known.has(k)) continue;
        const n = (qCoverage.get(k) as { n: number }).n;
        if (n) known.add(k), uses.set(k, n), coverage.push({ ingredient: i.trim(), recipes: n });
        else if (!unknown.includes(i.trim())) unknown.push(i.trim());
      }
      // candidates come only from non-staple words: "salt" alone would pull in most of the corpus (and block serve's thread)
      const drivers = [...known].filter((k) => !STAPLES.includes(k));
      const pantry = (from: string[], minUsed: number) => qPantry.all(JSON.stringify([...known]), JSON.stringify(STAPLES), max_missing, limit, JSON.stringify(from), minUsed) as Recipe[];
      // 2 words used keeps "freezing eggs" out of eggs+tomato; when no recipe has 2 (eggs + caviar), recipes with the rarest word:
      // the most telling one, and cheap (all 40k egg recipes took 1.5 s on serve's thread)
      let rows = drivers.length ? pantry(drivers, Math.min(2, drivers.length)) : [];
      if (!rows.length && drivers.length > 1) rows = pantry([drivers.reduce((a, b) => (uses.get(a)! <= uses.get(b)! ? a : b))], 1);
      if (!rows.length) return { found: false, unknown_ingredients: unknown, ...(coverage.length ? { coverage } : {}), corpus };
      return {
        found: true,
        unknown_ingredients: unknown,
        coverage,
        recipes: rows.map((r) => {
          const list = JSON.parse(r.ingredients_json) as string[];
          return {
            name: r.name,
            missing: list.filter((n) => !known.has(ingredientKey(n)) && !STAPLES.includes(ingredientKey(n))),
            used: list.filter((n) => known.has(ingredientKey(n))),
            avg_rating: r.avg_rating === null ? null : r2(r.avg_rating),
            n_ratings: r.n_ratings,
            minutes: r.minutes,
            cite: cite(r),
          };
        }),
        corpus,
      };
    },

    cookbookRead({ topic }) {
      const t = terms(topic);
      if (!t.length) return notFound;
      // every word first; only then any word, marked partial with the words that hit, so a loose hit never reads as a sure one
      let match: "all" | "partial" = "all";
      let pages = qPage.all(t.join(" ")) as PageRow[];
      if (!pages.length && t.length > 1) (match = "partial"), (pages = qPage.all(t.join(" OR ")) as PageRow[]);
      const p = pages[0];
      if (!p) return notFound;
      return {
        found: true,
        match,
        ...(match === "partial" ? { matched_terms: t.filter((w) => qPageHas.get(p.title, w)).map((w) => w.slice(1, -1).toLowerCase()) } : {}),
        title: p.title,
        kind: p.kind,
        text: p.text.slice(0, maxChars),
        truncated: p.text.length > maxChars,
        other_titles: pages.slice(1).map((o) => o.title),
        cite: { source: "wikibooks", title: p.title, url: p.url, revid: p.revid, license: LICENSE },
        corpus,
      };
    },
  };
}
