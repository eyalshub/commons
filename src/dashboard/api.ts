import type { DashboardDeps } from "./http.ts";

export type Route = { method: "GET" | "POST"; path: string /* "/conversations/:id" */; handle(params: Record<string, string>, query: URLSearchParams, body: unknown): unknown };

/** A refusal with its HTTP status; the message names the field or the missing row. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A non-JSON answer (a full body, the JSONL export): sent as is, as an attachment when `filename` is set. */
export class Download {
  readonly body: string;
  readonly contentType: string;
  readonly filename?: string;
  constructor(body: string, contentType: string, filename?: string) {
    this.body = body;
    this.contentType = contentType;
    if (filename) this.filename = filename;
  }
}

/** Every GET of §9.2 (Task 12). */
export function readRoutes(_deps: DashboardDeps): Route[] {
  return [];
}
