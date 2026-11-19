import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The cookbook corpus import (chef spec §5.1, §5.4): Food.com CSVs and Wikibooks pages into one SQLite file.
 * Hand-written parsers, so no dependency is added. The same inputs give the same rows (file order for recipes, title order for pages).
 */

export type Page = { title: string; kind: "technique" | "cuisine"; revid: number; text: string };

/** RFC 4180 records from a stream of text chunks: quoted fields, "" for a quote, CRLF or LF, newlines inside quotes. */
export function* csvRecords(chunks: Iterable<string>): Generator<string[]> {
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let quoteSeen = false; // a quote ended a quoted section; the next char decides between "" and the field's end
  let cr = false; // the last char was \r: a following \n belongs to it
  for (const text of chunks) {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (cr) {
        cr = false;
        if (c === "\n") continue;
      }
      if (quoteSeen) {
        quoteSeen = false;
        if (c === '"') {
          field += '"';
          quoted = true;
          continue;
        }
      }
      if (quoted) {
        if (c === '"') (quoted = false), (quoteSeen = true);
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") row.push(field), (field = "");
      else if (c === "\n" || c === "\r") {
        cr = c === "\r";
        row.push(field), (field = "");
        yield row;
        row = [];
      } else field += c;
    }
  }
  if (field !== "" || row.length) row.push(field), yield row;
}

export const parseCsv = (text: string): string[][] => [...csvRecords([text])];

/** A Python list literal of strings, as Food.com stores ingredients, steps and tags: `['a', "b's"]`. */
export function parsePyList(s: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const q = s[i];
    if (q !== "'" && q !== '"') continue;
    let v = "";
    for (i++; i < s.length && s[i] !== q; i++) {
      if (s[i] === "\\" && i + 1 < s.length) v += s[++i];
      else v += s[i];
    }
    out.push(v);
  }
  return out;
}

/** The match key of an ingredient: lowercase, single spaces, the last word singular (`ies`→`y`, `oes`/`ches`/`shes`/`xes`/`sses` lose `es`, else one `s` unless `ss`; a final `ie` becomes `y`). */
export function ingredientKey(s: string): string {
  const k = s.toLowerCase().trim().replace(/\s+/g, " ");
  const one = k.endsWith("ies") ? `${k.slice(0, -3)}y` : /(oes|ches|shes|xes|sses)$/.test(k) ? k.slice(0, -2) : k.endsWith("s") && !k.endsWith("ss") ? k.slice(0, -1) : k;
  return one.endsWith("ie") ? `${one.slice(0, -2)}y` : one; // cookie and cookies, berry and berries meet on -y
}

/** The Food.com page a recipe was scraped from: the name's words joined by `-`, then the id. */
export const recipeUrl = (id: number, name: string): string => `https://www.food.com/recipe/${name.trim().split(/\s+/).join("-")}-${id}`;

export const wikibooksUrl = (title: string): string => `https://en.wikibooks.org/wiki/${encodeURI(title.replace(/ /g, "_"))}`;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n === 160 ? " " : String.fromCodePoint(n);
  });

/** One MediaWiki `action=parse&prop=text|revid&format=json` answer → title, revid and the page as plain text. */
export function parseWikibooksParse(json: unknown): { title: string; revid: number; text: string } {
  const p = (json as { parse?: { title?: unknown; revid?: unknown; text?: { "*"?: unknown } } } | null)?.parse;
  if (!p || typeof p.title !== "string" || typeof p.revid !== "number" || typeof p.text?.["*"] !== "string") throw new Error("not a MediaWiki parse answer");
  const text = decode(
    p.text["*"]
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<span class="mw-editsection"[\s\S]*?<\/span>\s*<\/span>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|table|ul|ol|dd|dt)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: p.title, revid: p.revid, text };
}

/** The file's text in chunks, hashed on the way; `hash()` is valid once the iteration ended. */
function readChunks(path: string): { chunks: Iterable<string>; hash: () => string } {
  const h = createHash("sha256");
  let digest = "";
  function* chunks() {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(1 << 20);
    const dec = new TextDecoder("utf-8");
    try {
      for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) {
        h.update(buf.subarray(0, n));
        yield dec.decode(buf.subarray(0, n), { stream: true });
      }
      yield dec.decode();
      digest = h.digest("hex");
    } finally {
      closeSync(fd);
    }
  }
  return { chunks: chunks(), hash: () => digest };
}

/** Records keyed by the header row's names. */
function* byHeader(records: Iterable<string[]>): Generator<Record<string, string>> {
  let head: string[] | undefined;
  for (const r of records) {
    if (!head) head = r;
    else if (r.length > 1 || r[0] !== "") yield Object.fromEntries(head.map((k, i) => [k, r[i] ?? ""]));
  }
}

const SCHEMA = `
create table recipes(id integer primary key, name text not null, minutes integer, tags_json text, ingredients_json text, steps_json text, n_ratings integer not null, avg_rating real);
create table recipe_ingredients(recipe_id integer not null, key text not null, name text not null);
create index recipe_ingredients_key on recipe_ingredients(key, recipe_id);
create index recipe_ingredients_recipe on recipe_ingredients(recipe_id, key); -- covering: pantry reads every key of 10k+ recipes
create virtual table recipes_fts using fts5(name, content='recipes', content_rowid='id', tokenize='porter unicode61');
create table pages(title text primary key, kind text not null, url text not null, revid integer not null, text text not null);
create virtual table pages_fts using fts5(title, text, content='pages', content_rowid='rowid', tokenize='porter unicode61');
create table meta(key text primary key, value text not null);
`;

/** Builds the corpus at `out` through a temp file and a rename, so a failed import leaves the old file. */
export function buildCorpus(opts: { recipesCsv: string; interactionsCsv: string; pages: Page[]; out: string; now: Date }): { recipes: number; pages: number; sha256: Record<string, string> } {
  // ratings first: 0 is a review without a rating (spec §5.4)
  const ratings = new Map<number, { sum: number; n: number }>();
  const inter = readChunks(opts.interactionsCsv);
  for (const r of byHeader(csvRecords(inter.chunks))) {
    const rating = Number(r.rating);
    if (!(rating > 0)) continue;
    const id = Number(r.recipe_id);
    const s = ratings.get(id) ?? { sum: 0, n: 0 };
    s.sum += rating;
    s.n++;
    ratings.set(id, s);
  }
  // two category members can redirect to one page: keep the first, never abort on the primary key
  const pages = [...new Map(opts.pages.map((p) => [p.title, p] as const).reverse()).values()].sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  mkdirSync(dirname(opts.out), { recursive: true });
  const tmp = `${opts.out}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  try {
    db.exec(SCHEMA);
    db.exec("begin");
    const insR = db.prepare("insert into recipes values (?, ?, ?, ?, ?, ?, ?, ?)");
    const insI = db.prepare("insert into recipe_ingredients values (?, ?, ?)");
    // streamed in file order, never held in memory: the same file gives the same rows (recipes are keyed by id)
    const rec = readChunks(opts.recipesCsv);
    let count = 0;
    for (const r of byHeader(csvRecords(rec.chunks))) {
      const id = Number(r.id);
      const name = r.name?.trim();
      if (!Number.isInteger(id) || !name) continue; // a nameless row cannot be looked up or cited
      const ingredients = parsePyList(r.ingredients ?? "");
      const minutes = Number(r.minutes);
      const s = ratings.get(id);
      insR.run(id, name, Number.isFinite(minutes) ? minutes : null, JSON.stringify(parsePyList(r.tags ?? "")), JSON.stringify(ingredients), JSON.stringify(parsePyList(r.steps ?? "")), s?.n ?? 0, s ? s.sum / s.n : null);
      const seen = new Set<string>(); // a recipe that lists an ingredient twice counts it once
      for (const n of ingredients) {
        const key = ingredientKey(n);
        if (key && !seen.has(key)) seen.add(key), insI.run(id, key, n.trim());
      }
      count++;
    }
    const insP = db.prepare("insert into pages values (?, ?, ?, ?, ?)");
    for (const p of pages) insP.run(p.title, p.kind, wikibooksUrl(p.title), p.revid, p.text);
    db.exec("insert into recipes_fts(recipes_fts) values ('rebuild'); insert into pages_fts(pages_fts) values ('rebuild')");
    const sha = { recipes: rec.hash(), interactions: inter.hash() };
    const insM = db.prepare("insert into meta values (?, ?)");
    for (const [k, v] of [["imported_at", opts.now.toISOString()], ["recipes", String(count)], ["pages", String(pages.length)], ["sha256_recipes", sha.recipes], ["sha256_interactions", sha.interactions]]) insM.run(k!, v!);
    db.exec("commit");
    db.close();
    renameSync(tmp, opts.out); // shortcut: on Windows this fails while serve holds the file open; stop serve before a rebuild
    return { recipes: count, pages: pages.length, sha256: sha };
  } catch (e) {
    if (db.isOpen) db.close();
    rmSync(tmp, { force: true });
    throw e;
  }
}
