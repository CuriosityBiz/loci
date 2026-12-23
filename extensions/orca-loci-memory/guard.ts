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
    // `\b` failed when a prefix preceded the keyword (`_` is a word char), so
    // AWS_SECRET_ACCESS_KEY=<value> passed unredacted (review rung, glm-5.4).
    // A lookbehind that excludes alphanumerics replaces it, a prefix group
    // consumes the whole identifier run so redact() hides name and value
    // together (no remnant for the entropy scan to re-flag), and the name set
    // gains the reviewer's additions. Placeholder values are not secrets: a
    // TypeScript lecture writes API_KEY=undefined, and that has to pass.
    re: /(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|token|password|passwd|passphrase|secret(?:[_-]?key)?|private[_-]?key|access[_-]?key|account[_-]?key)\s*[=:]\s*["']?(?!(?:undefined|null|true|false|none)\b)[^\s"',;]{6,}/i,
  },
  { kind: "bearer", re: /\bauthorization:\s*bearer\s*[A-Za-z0-9._~+/=-]{8,}/i },
  // The optional user part catches the usual Redis form redis://:pw@host, and
  // the i flag catches capitalised schemes (review rung, glm-5.4).
  { kind: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/(?:[^/\s:@]+)?:[^/\s@]+@/i },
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
  // Identifier punctuation (_ - = .) does not count as a character class:
  // LOCI_MEMORY_EXTRACT_TIMEOUT_S=45 has three classes by a raw count but is
  // an environment variable, not a secret (the §4.6 fixtures in guard.test.mjs).
  if (/[^A-Za-z0-9_\-=.]/.test(core)) classes += 1;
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
  // The entropy rule reads one token at a time: the whole text when it is a
  // single token, then each whitespace-delimited word of a sentence.
  const whole = isHighEntropyToken(text);
  if (whole) return whole;
  for (const word of text.split(/\s+/)) {
    const found = isHighEntropyToken(word);
    if (found) return found;
  }
  return null;
}

/** One save over this size is blocked: one fact per save (§4.6). */
export const SAVE_CAP_CHARS = 4000;

export interface SaveGateDecision {
  block: boolean;
  reason?: string;
}

/**
 * The `tool_call` gate decision for one `mcp__loci__loci_save` call (§4.6):
 * a secret in the content or in the source_uri or in the save-time taxonomy
 * fields (topic / category / subcategory, item 33) blocks with its kind
 * named; a save over SAVE_CAP_CHARS blocks with the one-fact-per-save
 * reason. The cap counts the content only; taxonomy fields are scanned but
 * never capped. The matcher blocks anything it cannot check (content that is
 * not a string): gates fail closed when they cannot decide.
 */
export function saveGateDecision(
  text: unknown,
  sourceUri?: unknown,
  topic?: unknown,
  category?: unknown,
  subcategory?: unknown,
): SaveGateDecision {
  if (typeof text !== "string") {
    return { block: true, reason: "loci-memory guard: cannot check the save content; blocked" };
  }
  const fields: unknown[] = [text, sourceUri, topic, category, subcategory];
  for (const field of fields) {
    const secret = typeof field === "string" ? findSecret(field) : null;
    if (secret) {
      return { block: true, reason: `loci-memory guard: ${secret.kind} found; remove it and save the rest` };
    }
  }
  if (text.length > SAVE_CAP_CHARS) {
    return {
      block: true,
      reason: `loci-memory guard: save is ${text.length} characters; save one fact per call`,
    };
  }
  return { block: false };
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