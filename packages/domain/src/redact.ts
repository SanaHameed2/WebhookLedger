/**
 * Scrubs secret-looking material from text that will be stored or logged: destination error messages and
 * response snippets are attacker/customer controlled and may echo credentials back.
 * Input is truncated BEFORE matching so hostile large inputs cannot make the scan expensive.
 * Best effort by design: it reduces accidental leakage; it is not a DLP system.
 */
const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/whsec_[A-Za-z0-9_-]+/g, "[REDACTED_SECRET]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[REDACTED_JWT]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)[^\s"',;}&]{4,}/gi, "$1[REDACTED]"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "[REDACTED_HEX]"],
  [/\b[A-Za-z0-9_-]{48,}\b/g, "[REDACTED_TOKEN]"],
];

export function redact(text: string, maxLen = 2048): string {
  let out = text.length > maxLen * 2 ? text.slice(0, maxLen * 2) : text;
  for (const [re, replacement] of RULES) out = out.replace(re, replacement);
  return out.length > maxLen ? out.slice(0, maxLen) : out;
}
