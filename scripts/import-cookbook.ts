/**
 * The cookbook corpus import (chef spec §5.1). Run once by the user; the data never enters the repo.
 *   node scripts/import-cookbook.ts pages --out <pages.json>
 *   node scripts/import-cookbook.ts build --recipes RAW_recipes.csv --interactions RAW_interactions.csv --pages <pages.json> [--out <db>]
 * `pages` reads the Wikibooks API (one request a second); `build` is offline.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildCorpus, parseWikibooksParse, type Page } from "../src/tools/cookbook/import.ts";

const API = "https://en.wikibooks.org/w/api.php";
const CATEGORIES: [string, Page["kind"]][] = [["Category:Cooking techniques", "technique"], ["Category:Cuisines", "cuisine"]];
const HEADERS = { "user-agent": "commons-cookbook-import (personal, one-time)" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request every 2 s; a 429, 5xx or maxlag error waits Retry-After (or 10, 20, 40, 80, 160 s) and tries again, 5 times at most. */
async function api(params: Record<string, string>): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    await sleep(2000);
    const r = await fetch(`${API}?${new URLSearchParams({ format: "json", maxlag: "5", ...params })}`, { headers: HEADERS });
    // MediaWiki can answer an error, maxlag included, inside a 200 body
    const j = r.ok ? await r.json() : (await r.body?.cancel(), undefined);
    if (j && !j.error) return j;
    const retry = j ? j.error.code === "maxlag" : r.status === 429 || r.status >= 500;
    if (!retry || attempt >= 5) throw new Error(j ? `${j.error.code} from the Wikibooks API: ${j.error.info}` : `${r.status} from the Wikibooks API`);
    const wait = Number(r.headers.get("retry-after")) || 10 * 2 ** attempt;
    console.log(`${j ? j.error.code : r.status}: waiting ${wait} s`);
    await sleep(wait * 1000);
  }
}

async function members(category: string): Promise<string[]> {
  const titles: string[] = [];
  let cont: string | undefined;
  do {
    const j = await api({ action: "query", list: "categorymembers", cmtitle: category, cmnamespace: "102", cmtype: "page", cmlimit: "500", ...(cont ? { cmcontinue: cont } : {}) });
    for (const m of j.query.categorymembers) titles.push(m.title);
    cont = j.continue?.cmcontinue;
  } while (cont);
  if (!titles.length) throw new Error(`${category} has no pages: check the category name`);
  return titles;
}

async function pages(out: string) {
  const all = new Map<string, Page["kind"]>();
  for (const [cat, kind] of CATEGORIES) for (const t of await members(cat)) if (!all.has(t)) all.set(t, kind);
  const result: Page[] = [];
  for (const [title, kind] of [...all].sort()) {
    const p = parseWikibooksParse(await api({ action: "parse", page: title, prop: "text|revid", redirects: "1" }));
    result.push({ title: p.title, kind, revid: p.revid, text: p.text });
    console.log(`${result.length}/${all.size} ${p.title} (rev ${p.revid})`);
  }
  writeFileSync(out, JSON.stringify(result.sort((a, b) => (a.title < b.title ? -1 : 1)), null, 1));
  console.log(`wrote ${result.length} pages to ${out}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const need = (name: string) => arg(name) ?? (console.error(`missing --${name}`), process.exit(2));

if (cmd === "pages") await pages(need("out"));
else if (cmd === "build") {
  const out = arg("out") ?? join(homedir(), "commons-data", "cookbook.db");
  const r = buildCorpus({ recipesCsv: need("recipes"), interactionsCsv: need("interactions"), pages: JSON.parse(readFileSync(need("pages"), "utf8")), out, now: new Date() });
  console.log(`cookbook: ${r.recipes} recipes, ${r.pages} pages → ${out}`);
  console.log(`sha256 recipes ${r.sha256.recipes}\nsha256 interactions ${r.sha256.interactions}`);
} else {
  console.error("usage: import-cookbook.ts pages --out <pages.json> | build --recipes <csv> --interactions <csv> --pages <json> [--out <db>]");
  process.exit(2);
}
