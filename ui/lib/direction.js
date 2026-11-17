// @ts-check
// A hand copy of DIRECTION in src/baseline.ts (which way is better, per baseline metric); test/ui-lib.test.ts checks the two are equal.

/** @type {Record<string, "lower" | "higher" | "neutral">} */
export const DIRECTION = {
  cost_per_turn_usd_p50: "lower", cost_per_turn_usd_p95: "lower", cost_per_conversation_usd_p50: "lower", cost_per_conversation_usd_p95: "lower",
  agent_input_tokens_p50: "lower", agent_input_tokens_p95: "lower", base_overhead_tokens_p50: "lower", requests_per_turn_p50: "lower", requests_per_turn_p95: "lower",
  model_spend_share: "neutral", tool_def_share: "lower", tools_offered_mean: "lower", tool_calls_by_name: "lower", tool_result_chars_p95: "lower", tool_error_rate: "lower",
  oversized_tool_results: "lower", tool_unused_share: "lower", searches_per_turn_p95: "lower",
  agent_spend_usd: "lower", side_spend_usd: "lower", overhead_spend_usd: "lower", cache_read_share: "higher", cache_breaks: "lower", error_rate: "lower",
  upstream_ttfb_ms_p50: "lower", upstream_ttfb_ms_p95: "lower",
};
