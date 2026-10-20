import type { Format } from "./catalog.ts";

/** An error body in the client's own provider shape: Anthropic `{ type: "error", error: { type, message } }`, OpenAI `{ error: { message, type, code } }`. */
export function errorBody(format: Format, status: number, code: string, message: string): string {
  if (format === "anthropic") return JSON.stringify({ type: "error", error: { type: code, message } });
  return JSON.stringify({ error: { message, type: status < 500 ? "invalid_request_error" : "server_error", code } });
}
