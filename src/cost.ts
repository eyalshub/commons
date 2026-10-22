import type { Catalog } from "./catalog.ts";
import type { Price } from "./config.ts";
import type { RequestRow, Usage } from "./record.ts";

export type PriceOverride = Partial<Record<"in" | "out" | "cache_read" | "cache_write", number>>;
export type CostLine = { seq: number; model: string; usage: Usage; reported: number | null; computed: number | null; unknown: boolean };
/** `agent` is client rows with no purpose (spec §8); `side` the client's rows with one (side calls); `overhead` Commons's own calls. */
export type CostResult = { lines: CostLine[]; agent: number; side: number; overhead: number; unknownModels: string[]; cacheRead: number; prompt: number };
/** A request row with its request_meta provider kind and its engine run's price snapshot (`RecordStore.pricedRows`); both absent on a bare row. */
export type PricedRow = RequestRow & { provider_kind?: string | null; price_json?: string | null };

const usageOf = (r: RequestRow): Usage => ({ input: r.usage_input, output: r.usage_output, cache_read: r.cache_read, cache_write: r.cache_write });

/** Usage fields an OpenAI-format row never carries (D1): priced as 0 once its usage frame arrived (or always, for the price-gap check), still NULL in storage and on the table. */
const NO_FIELD: Record<string, (keyof Usage)[]> = { chat_completions: ["cache_read", "cache_write"], embeddings: ["output", "cache_read", "cache_write"] };
/** The endpoint whose usage format the row carries: a messages row served by an openai-kind provider was translated, so its usage is OpenAI's.
 * The kind is the row's recorded provider kind; a row without one (unknown, pre-M6) falls back to the catalog by served model (M5). */
function usageFormat(r: PricedRow, catalog: Catalog): string {
  if (r.endpoint !== "messages") return r.endpoint;
  if (r.provider_kind === "openai") return "chat_completions";
  if (r.provider_kind === "anthropic") return r.endpoint;
  try {
    return catalog.resolve(r.served_model, "anthropic").provider?.kind === "openai" ? "chat_completions" : r.endpoint;
  } catch {
    return r.endpoint; // no defaults.anthropic for an uncatalogued name: nothing says it was translated
  }
}
function pricedUsage(r: RequestRow, format: string, always = false): Usage {
  const u = usageOf(r);
  const none = NO_FIELD[format];
  if (always || u.input !== null) for (const k of none ?? []) u[k] ??= 0;
  if (none && u.input !== null) u.input = Math.max(0, u.input - (u.cache_read ?? 0)); // F1: OpenAI's prompt_tokens includes the cached tokens, priced once at cache_read
  return u;
}

const FIELDS = [["input", "in"], ["output", "out"], ["cache_read", "cache_read"], ["cache_write", "cache_write"]] as const;

/** A price field is missing for usage the row has (NULL usage counts as needing it): the row cannot be priced, never priced as zero. */
const priceGap = (u: Usage, price: PriceOverride | undefined) => FIELDS.some(([uk, pk]) => price?.[pk] === undefined && u[uk] !== 0);

/** USD for one row, or null when a usage field is NULL or a needed price field is missing. */
function compute(u: Usage, price: PriceOverride | undefined): number | null {
  if (priceGap(u, price) || FIELDS.some(([uk]) => u[uk] === null)) return null;
  return FIELDS.reduce((sum, [uk, pk]) => sum + u[uk]! * (price?.[pk] ?? 0), 0) / 1e6;
}

/**
 * Prices every row: a reported cost wins, else the override over the row's run snapshot price (the catalog when the row has no snapshot);
 * unknown rows are excluded from every total. A price edit after a run never changes what that run's rows cost.
 */
export function priceRequests(rows: PricedRow[], catalog: Catalog, override?: PriceOverride): CostResult {
  const result: CostResult = { lines: [], agent: 0, side: 0, overhead: 0, unknownModels: [], cacheRead: 0, prompt: 0 };
  const snapshots = new Map<string, Record<string, Price>>();
  const snapshot = (json: string) => snapshots.get(json) ?? snapshots.set(json, JSON.parse(json) as Record<string, Price>).get(json)!;
  for (const r of rows) {
    if (r.endpoint === "count_tokens") continue; // a token count has no usage and is never spend
    const price = r.price_json ? snapshot(r.price_json)[r.served_model] : catalog.price(r.served_model);
    const usage = usageOf(r);
    const format = usageFormat(r, catalog);
    const priced = pricedUsage(r, format);
    const merged = override ? { ...price, ...override } : price;
    const computed = compute(priced, merged);
    const reported = r.cost_usd;
    const cost = reported ?? computed;
    if (reported === null && priceGap(pricedUsage(r, format, true), merged) && !result.unknownModels.includes(r.served_model)) result.unknownModels.push(r.served_model);
    result.lines.push({ seq: r.seq, model: r.served_model, usage, reported, computed, unknown: cost === null });
    // spec §8: agent = client rows with no purpose; side = the client's side calls
    const bucket = r.origin === "commons" ? "overhead" : r.purpose == null ? "agent" : "side";
    if (cost !== null) result[bucket] += cost;
    if (bucket === "agent" && priced.input !== null) {
      // priced input is the uncached part in both formats (F1), so prompt tokens = input + cache_read + cache_write
      result.cacheRead += priced.cache_read ?? 0;
      result.prompt += priced.input + (priced.cache_read ?? 0) + (priced.cache_write ?? 0);
    }
  }
  return result;
}

const usd = (n: number) => `$${n.toFixed(6)}`;
const num = (n: number | null) => (n === null ? "-" : String(n));

export function renderCostTable(result: CostResult): string {
  const head = ["seq", "model", "input", "output", "cache_read", "cache_write", "cost"];
  const body = result.lines.map((l) => [
    String(l.seq), l.model, num(l.usage.input), num(l.usage.output), num(l.usage.cache_read), num(l.usage.cache_write),
    l.unknown ? "unknown" : usd(l.reported ?? l.computed!) + (l.reported !== null ? " (reported)" : ""),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === 1 || i === 6 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ").trimEnd();
  const out = [fmt(head), ...body.map(fmt), "", `agent     ${usd(result.agent)}`, ...(result.side > 0 ? [`side      ${usd(result.side)}`] : []), `overhead  ${usd(result.overhead)}`];
  if (result.prompt > 0) out.push(`cache hit ${((100 * result.cacheRead) / result.prompt).toFixed(1)}% of agent prompt tokens (${result.cacheRead} of ${result.prompt})`);
  if (result.unknownModels.length) out.push(`unknown prices: ${result.unknownModels.join(", ")} (add a price in commons.yaml or pass --input/--output/--cache-read/--cache-write)`);
  return out.join("\n") + "\n";
}
