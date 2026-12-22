/**
 * guard.ts — the secret gate and redaction for pi-originated saves
 * (plan §4.6). The pattern list is data: one table, extended only through
 * it. The same matcher runs in three places: the `tool_call` gate for
 * `mcp__loci__loci_save`, the extraction validator, and the compaction
 * harvest. Redaction replaces matches with `[redacted:<kind>]` before the
 * transcript leaves the process. Erasable TypeScript only, so `node --test`
 * can load it directly.
 */

export interface SecretMatch {
  kind: string;
  match: string;
}

interface SecretPattern {
  kind: string;
  re: RegExp;
}

/** Pattern families of §4.6. Data only — extend through this table. */
export const SECRET_PATTERNS: SecretPattern[] = [
  { kind: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    kind: "token",
    re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[bps]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,})\b/,
  },
  {
    kind: "credential-assignment",
    re: /\b(?:api[_-]?key|apikey|token|password|passwd|secret|access[_-]?key)\s*[=:]\s*["']?[^\s"',;]{6,}/i,
  },
  { kind: "bearer", re: /\bauthorization:\s*bearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { kind: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/ },
  {
    kind: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{128})$/i;

/** True when the token looks like a path rather than a secret. */
function pathLike(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith(".") ||
    token.startsWith("~") ||
    token.includes("..") ||
    token.includes("/") ||
    token.includes("\\")
  );
}

/** High-entropy rule of §4.6: length ≥ 32, ≥ 3 character classes, no spaces. */
export function isHighEntropyToken(token: string): SecretMatch | null {
  if (typeof token !== "string") return null;
  const core = token.replace(/^["'(\[<]+|["')\]>,.;:]+$/g, "");
  if (core.length < 32) return null;
  if (/\s/.test(core)) return null;
  if (UUID_RE.test(core)) return null;
  if (HEX_HASH_RE.test(core)) return null;
  if (pathLike(core)) return null;
  let classes = 0;
  if (/[a-z]/.test(core)) classes += 1;
  if (/[A-Z]/.test(core)) classes += 1;
  if (/[0-9]/.test(core)) classes += 1;
  if (/[^A-Za-z0-9]/.test(core)) classes += 1;
  if (classes >= 3) return { kind: "high-entropy", match: core };
  return null;
}

/** First secret in the text, or null. Fail-closed: callers block on null-safe errors. */
export function findSecret(text: string): SecretMatch | null {
  if (typeof text !== "string" || !text) return null;
  for (const pattern of SECRET_PATTERNS) {
    const match = pattern.re.exec(text);
    if (match) return { kind: pattern.kind, match: match[0] };
  }
  return isHighEntropyToken(text);
}

/** Replace every secret match with `[redacted:<kind>]`. */
export function redact(text: string): string {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    const flags = pattern.re.flags.includes("g") ? pattern.re.flags : `${pattern.re.flags}g`;
    out = out.replace(new RegExp(pattern.re.source, flags), `[redacted:${pattern.kind}]`);
  }
  // High-entropy tokens: scan whitespace-delimited words.
  out = out
    .split(/(\s+)/)
    .map((word) => {
      if (!word || /^\s+$/.test(word)) return word;
      const match = isHighEntropyToken(word);
      return match ? word.replace(match.match, `[redacted:${match.kind}]`) : word;
    })
    .join("");
  return out;
}