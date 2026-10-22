import type { DatabaseSync } from "node:sqlite";

const BODY = /\b(request_json|response_json|delta_json|error_json)\b|\br\.\*|select \* from requests\b/;

/** Every SQL text `db.prepare` sees while `run` runs (the dashboard prepares per call). */
export async function capture(db: DatabaseSync, run: () => unknown): Promise<string[]> {
  const seen = new Set<string>();
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => (seen.add(sql), prepare(sql))) as typeof db.prepare;
  try {
    await run();
  } finally {
    db.prepare = prepare;
  }
  return [...seen];
}

/**
 * The §11.2 rule for list and metric SQL: no body column, and every read of `requests` through a covering index (or one row by its id,
 * for columns stored before the bodies). Returns one line per violation; `reads` counts the requests reads checked.
 */
export function planViolations(db: DatabaseSync, sqls: string[]): { violations: string[]; reads: number } {
  const violations: string[] = [];
  let reads = 0;
  for (const sql of sqls) {
    if (/^\s*(pragma|explain)\b/i.test(sql)) continue;
    if (BODY.test(sql)) violations.push(`reads a body column: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
    for (const { detail } of db.prepare(`explain query plan ${sql}`).all() as { detail: string }[]) {
      if (!/^(SCAN|SEARCH) (r|l|requests|r2)\b/.test(detail)) continue;
      reads++;
      if (!/USING COVERING INDEX|USING INDEX sqlite_autoindex_requests_1 \(id=\?\)/.test(detail)) violations.push(`${detail}: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  return { violations, reads };
}
