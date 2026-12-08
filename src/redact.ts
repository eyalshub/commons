/** Spec §13: first 6 and last 4 characters when the value is 18 or longer, else "***". */
export function maskToken(value: string): string {
  return value.length >= 18 ? `${value.slice(0, 6)}…${value.slice(-4)}` : "***";
}

const SECRET_NAME = "KEY|TOKEN|SECRET|PASSWORD|PASSWD";

/** Replaces capture `group` of every match with mask(group), at the group's own offset (`d` flag indices). */
function maskGroup(
  text: string,
  re: RegExp,
  group: number,
  skip: (m: RegExpExecArray) => boolean = () => false,
  mask: (value: string) => string = maskToken,
): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (skip(m)) continue;
    const [start, end] = m.indices![group];
    out += text.slice(last, start) + mask(m[group]);
    last = end;
  }
  return out + text.slice(last);
}

/** An env-style value that is a reference or a placeholder, or a name declared public, is not a secret. */
const notSecret = (m: RegExpExecArray) => m[1].startsWith("PUBLIC") || /^[$<]/.test(m[m.length - 1]);

const RULES: [RegExp, number, ((m: RegExpExecArray) => boolean)?, ((value: string) => string)?][] = [
  [/:\/\/[^\s/:@]+:([^\s@/]+)@/gd, 1],
  // KEY="v", KEY='v', KEY=\"v\" (escaped inside a JSON string); group 2 is the delimiter, escapes and newlines are part of the value.
  // A backslash has exactly one parse (`\\[\s\S]`), so an unclosed quote cannot backtrack exponentially.
  [new RegExp(`\\b([A-Z0-9_]*(?:${SECRET_NAME}))=(\\\\?["'])((?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*?)\\2`, "gd"), 3, notSecret],
  [new RegExp(`\\b([A-Z0-9_]*(?:${SECRET_NAME}))=([^\\s"'\\\\;,]+)`, "gd"), 2, notSecret],
  // "k":"v" bare, or \"k\":\"v\" when the JSON is itself inside a JSON string; group 1 is the delimiter.
  // The key name is bounded: unbounded runs retried at every "key" of a long value, which made it quadratic (80k characters took ~0.9 s).
  [/(\\?")([^"\\]{0,100}(?:key|token|secret|password|authorization|cookie)[^"\\]{0,100})\1\s*:\s*\1((?:(?!\1)(?:[^"\\]|\\.))*)\1/gdi, 3],
  [/--[\w-]*(?:token|password|secret|key)[= ]["']?([^\s"']+)/gd, 1],
  [/\bAuthorization:\s*(?:Bearer|Basic)\s+([^\s"',]+)/gdi, 1],
  [/\bCookie:\s*([^\r\n"]*)/gdi, 1, undefined, (v) => maskGroup(v, /([^=;\s]+)=([^;\s]+)/gd, 2)],
  [/-----BEGIN ([A-Z ]+)-----\s*([\s\S]*?)\s*-----END \1-----/gd, 2],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/gd, 0],
  [/\b(?:sk-|sk_live_|ghp_|github_pat_|xox[a-z]-|AIza|AKIA|npm_|glpat-|hf_)[\w-]{10,}/gd, 0],
];

/** Masks secrets in `text` (spec §13). `ownSecrets` (Commons's configured keys) are replaced literally and fully with "***". */
export function redactSecrets(text: string, ownSecrets: readonly string[] = []): string {
  return redactCount(text, ownSecrets).text;
}

/** `redactSecrets`, and how many values it masked (each own-secret occurrence and each rule match; a Cookie header counts once). */
export function redactCount(text: string, ownSecrets: readonly string[] = []): { text: string; count: number } {
  let count = 0;
  const counted = (mask: (value: string) => string) => (value: string) => (count++, mask(value));
  // longest first: a short secret inside a long one must not leave the long one's tail
  for (const s of [...ownSecrets].sort((x, y) => y.length - x.length)) if (s) text = text.replaceAll(s, () => (count++, "***"));
  for (const [re, group, skip, mask = maskToken] of RULES) text = maskGroup(text, re, group, skip, counted(mask));
  return { text, count };
}
