import type { Catalog } from "./catalog.ts";
import type { RequestRow, Usage } from "./record.ts";

export type PriceOverride = Partial<Record<"in" | "out" | "cache_read" | "cache_write", number>>;
export type CostLine = { seq: number; model: string; usage: Usage; reported: number | null; computed: number | null; unknown: boolean };
export type CostResult = { lines: CostLine[]; agent: number; overhead: number; unknownModels: string[] };

const usageOf = (r: RequestRow): Usage => ({ input: r.usage_input, output: r.usage_output, cache_read: r.cache_read, cache_write: r.cache_write });

/** USD for one row, or null when a usage field or a price is missing (never zero for "don't know"). */
function compute(u: Usage, price: PriceOverride | undefined): number | null {
  if (!price || u.input === null || u.output === null || u.cache_read === null || u.cache_write === null) return null;
  const { in: pin = 0, out = 0, cache_read = 0, cache_write = 0 } = price;
  return (u.input * pin + u.output * out + u.cache_read * cache_read + u.cache_write * cache_write) / 1e6;
}

/** Prices every row: a reported cost wins, else the catalog (or override) price; unknown rows are excluded from both totals. */
export function priceRequests(rows: RequestRow[], catalog: Catalog, override?: PriceOverride): CostResult {
  const result: CostResult = { lines: [], agent: 0, overhead: 0, unknownModels: [] };
  for (const r of rows) {
    const price = catalog.price(r.served_model);
    const usage = usageOf(r);
    const computed = compute(usage, override ? { ...price, ...override } : price);
    const reported = r.cost_usd;
    const cost = reported ?? computed;
    if (!price && !override && reported === null && !result.unknownModels.includes(r.served_model)) result.unknownModels.push(r.served_model);
    result.lines.push({ seq: r.seq, model: r.served_model, usage, reported, computed, unknown: cost === null });
    if (cost !== null) result[r.origin === "commons" ? "overhead" : "agent"] += cost;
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
  const out = [fmt(head), ...body.map(fmt), "", `agent     ${usd(result.agent)}`, `overhead  ${usd(result.overhead)}`];
  if (result.unknownModels.length) out.push(`unknown prices: ${result.unknownModels.join(", ")} (add a price in commons.yaml or pass --input/--output/--cache-read/--cache-write)`);
  return out.join("\n") + "\n";
}
