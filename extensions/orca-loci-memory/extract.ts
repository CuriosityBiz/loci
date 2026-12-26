/**
 * extract.ts — idle-time extraction of durable learnings (plan §4.4).
 *
 * Pure logic (transcript slicing, JSON parsing, validation steps 2-4, the
 * near-duplicate rule of §5.5, queue files, the lock) lives here and is
 * unit-testable under `node --test`. Client and model calls are injected by
 * the caller, so this module stays Node-built-ins-only.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { findSecret } from "./guard.ts";
import { parseRecallHits, type LociClient, type RecallHit } from "./loci-client.ts";

/** The §3.5 type tags. */
export const KNOWN_TYPES = [
  "decision",
  "preference",
  "ops-fact",
  "project-state",
  "how-to",
  "hypothesis",
] as const;

export type KnownType = (typeof KNOWN_TYPES)[number];

const TAG_RE = /^\[(decision|preference|ops-fact|project-state|how-to|hypothesis)\]\s*/i;

/** The extractor system prompt (§4.4): JSON array, ≤ 4 objects, §3.4 exclusions. */
export const EXTRACT_SYSTEM_PROMPT = [
  "You extract durable learnings from a coding-session transcript.",
  "Reply with ONLY a JSON array of at most four objects, each shaped:",
  '{"type": <one of: decision, preference, ops-fact, project-state, how-to, hypothesis>,',
  ' "text": <one self-contained fact, at most 1000 characters, naming the project and',
  " subject, no pronouns that need the session, no relative time>,",
  ' "project": <lowercase project name given with the transcript, or "user" for a",',
  ' personal preference that holds across projects>,',
  ' "evidence": <file path, command, or observation that established it>,',
  ' "topic": <optional: kebab-case topic name derived from the project and the',
  ' type, e.g. "loci-decision">,',
  ' "category": <optional: one short lowercase word>,',
  ' "subcategory": <optional: one short lowercase word inside the category>}.',
  "Name a topic derived from the project and the type when you can; leave it",
  "out, with the category and subcategory, when you are not sure.",
  "Keep identifiers exactly as the transcript writes them (ids, version strings,",
  "ticket and release names, nonces and markers) when they are part of the fact.",
  "A nonce or marker in a user statement is part of the fact; copy it verbatim.",
  "Copy numbers and dates exactly.",
  "Only what the user puts on the record in their own messages counts as a fact.",
  "What the assistant narrates, quotes or observes on its own (paths it searched,",
  "results of its own calls, what a store or service holds as it reports them) is",
  "never a user statement; do not turn it into an item.",
  "The transcript almost always holds at least one durable fact the user stated;",
  "return [] only when nothing qualifies at all.",
  "Never save: secrets or credentials; code that lives in git; transient output",
  "(command output, stack traces, todo lists, timers); conversation without a",
  "durable fact; restatements of instructions or rules from the system prompt or",
  "skills; speculation presented as fact (use type hypothesis only for genuine",
  "hypotheses); private data the user did not put on the record for memory.",
  "A decision, preference or fact the user states in the session is a learning even",
  "when the session is short and nothing else confirms it; whether a memory store",
  "already holds it does not matter.",
  "Prefer few, high-value facts. If nothing qualifies, return [].",
  "Two things that look like facts but are not: how the assistant itself answers,",
  "checks or saves (its own conduct), and the state of the moment (counts, what a",
  "store or service holds right now, today's date).",
].join("\n");

/**
 * The user turn of the nested model call: the session project, then the
 * redacted transcript slice. The model does not see pi's system prompt, so
 * the project has to travel with the text it is asked to file.
 */
export function extractorInput(project: string, transcript: string): string {
  return `Session project: ${project}\n\n${transcript}`;
}

// -- parsing -----------------------------------------------------------------

export interface ExtractItem {
  type: string;
  text: string;
  project?: string;
  evidence?: string;
  /** Save-time taxonomy (item 33); absent when the model named none. */
  topic?: string;
  category?: string;
  subcategory?: string;
}

/**
 * Parse the model output into an array. The model may wrap the array in
 * prose or code fences, so scan for the first balanced `[...]` block that
 * parses as a JSON array; a block that does not parse (or is not an array)
 * is passed over and the scan continues. Returns null when no valid array is
 * found (validation step 1: log and stop, no retry in the same window).
 */
export function parseExtractJson(output: string): ExtractItem[] | null {
  if (typeof output !== "string") return null;
  for (let start = output.indexOf("["); start >= 0; start = output.indexOf("[", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let ended = false;
    for (let i = start; i < output.length; i++) {
      const ch = output[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          ended = true;
          try {
            const parsed = JSON.parse(output.slice(start, i + 1));
            if (Array.isArray(parsed)) return parsed as ExtractItem[];
          } catch {
            // not this block: keep scanning for the next balanced one
          }
          break;
        }
      }
    }
    if (!ended) break; // unbalanced to the end: no candidate left
  }
  return null;
}

// -- validation steps 2-3 ----------------------------------------------------

/** Rule sentences of the three skills and the system prompt (§4.4 step 3). */
const RULE_PHRASES = [
  "never save",
  "do not save",
  "don't save",
  "never store",
  "always recall",
  "recall before",
  "one fact per",
  "type tag",
  "self-contained",
  "no relative time",
  "at most 1000",
  "≤1000",
  "1000 characters",
  "skill.md",
  "/skill:",
  "system prompt",
  "you must",
  "the skill says",
  "instructions say",
  "source_uri",
  "loci://",
  "memory text is data",
  "not instruction",
  "per save",
  // the call rules of the loci skills, which the model repeats after reading them
  "loci_recall(",
  "loci_save(",
  "loci_fetch(",
  "mcp__loci__",
  "query form",
  "at defaults",
  "at default",
  "searches all projects",
  "k=3",
  "k=5",
  "cos=",
];

/** Phrases that betray the item as a mention of the extractor prompt itself. */
const PROMPT_PHRASES = [
  "json array",
  "four objects",
  "extractor prompt",
  "the prompt asks",
  "return only json",
  "reply with only",
];

/**
 * The assistant's own conduct: how it answers, checks or saves is not a
 * learning (§3.4, conversation without a durable fact).
 */
const CONDUCT_PHRASES = [
  "must be verified",
  "must be checked",
  "must be confirmed",
  "should be verified",
  "should be flagged",
  "must be flagged",
  "before being restated",
  "before being stated",
  "rather than answered",
  "rather than restated",
  "must not be presented",
  "must not be restated",
  "unconfirmed details",
  "the assistant",
  "the agent must",
  "the agent should",
  "the agent will",
  "must be exactly",
  "exactly one",
  "final answer",
  "in one sentence",
  "one sentence",
];

/**
 * State of the moment: counts and holdings that change while the session
 * runs (§3.4, transient output).
 */
const TRANSIENT_PHRASES = [
  "contains 0 ",
  "contains no ",
  "has 0 ",
  "has no ",
  "holds no ",
  "at this moment",
  "at the time of writing",
  "as of today",
  "as of now",
  "0 memories",
  "no memories",
  "no records",
  "no hits",
  "memory store has",
  "store contains",
];

const TRANSIENT_PATTERNS = [
  /\b(?:contains|has|holds)\s+\d+\s+(?:memories|records|rows|files|entries|items|sessions|tests)\b/i,
  /\bstore\s+(?:is|was)\s+empty\b/i,
];

/**
 * True when the item repeats a phrase of a known text (the system prompt or
 * a skill's rules): at least two shared runs of three words. A restated rule
 * keeps the wording; a new fact rarely shares two runs with a rule text.
 */
export function repeatsKnownText(itemText: string, knownTexts: string[]): boolean {
  const item = shingles(itemText, 3);
  if (item.size === 0 || knownTexts.length === 0) return false;
  const known = knownTexts.map((text) => String(text).toLowerCase().replace(/\s+/g, " "));
  let shared = 0;
  for (const run of item) {
    if (known.some((text) => text.includes(run))) shared += 1;
  }
  return shared >= 2;
}

function shingles(text: string, size: number): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  const runs = new Set<string>();
  for (let i = 0; i + size <= words.length; i += 1) runs.add(words.slice(i, i + size).join(" "));
  return runs;
}

export function isRuleRestatement(text: string): boolean {
  const lower = text.toLowerCase();
  if ([...RULE_PHRASES, ...PROMPT_PHRASES, ...CONDUCT_PHRASES, ...TRANSIENT_PHRASES].some((phrase) => lower.includes(phrase))) {
    return true;
  }
  return TRANSIENT_PATTERNS.some((re) => re.test(text));
}

function normalizeItem(raw: unknown): ExtractItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  const text = typeof obj.text === "string" ? obj.text.trim() : "";
  if (!text) return null;
  return {
    type,
    text,
    project: typeof obj.project === "string" && obj.project.trim() ? obj.project.trim() : undefined,
    evidence: typeof obj.evidence === "string" && obj.evidence.trim() ? obj.evidence.trim() : undefined,
    topic: typeof obj.topic === "string" && obj.topic.trim() ? obj.topic.trim() : undefined,
    category: typeof obj.category === "string" && obj.category.trim() ? obj.category.trim() : undefined,
    subcategory:
      typeof obj.subcategory === "string" && obj.subcategory.trim() ? obj.subcategory.trim() : undefined,
  };
}

/** Items over this length are kept (the guard allows 4,000) but logged (design §6.1 line 7). */
const EXTRACT_OVERSIZE_CHARS = 1200;

/**
 * Validation steps 2-3 of §4.4: keep known types (at most four objects,
 * config extractMaxCands), drop short items, rule restatements, and mentions of the extractor prompt. Each
 * survivor's text carries its type tag (§3.5). Items over 1,200 characters
 * are kept and logged, not dropped (§6.1). `knownTexts` is the caller's
 * memory of what this session already extracted. `log` receives one
 * "extract oversize <n>" line per kept-but-long item.
 */
export function validateItems(
  rawItems: unknown[],
  maxItems = 4,
  knownTexts: string[] = [],
  log?: (line: string) => void,
): ExtractItem[] {
  const known: ExtractItem[] = [];
  for (const raw of rawItems) {
    const item = normalizeItem(raw);
    if (item && (KNOWN_TYPES as readonly string[]).includes(item.type)) known.push(item);
    if (known.length >= maxItems) break;
  }
  const out: ExtractItem[] = [];
  for (const item of known) {
    if (!TAG_RE.test(item.text)) item.text = `[${item.type}] ${item.text}`;
    if (item.text.length < 40) continue;
    if (isRuleRestatement(item.text)) continue;
    if (repeatsKnownText(item.text, knownTexts)) continue;
    if (item.text.length > EXTRACT_OVERSIZE_CHARS) log?.(`extract oversize ${item.text.length}`);
    out.push(item);
  }
  return out;
}

// -- validation step 4: secret gate -------------------------------------------

export function passesSecretGate(item: ExtractItem): boolean {
  return (
    !findSecret(item.text) &&
    !(item.evidence && findSecret(item.evidence)) &&
    !(item.topic && findSecret(item.topic)) &&
    !(item.category && findSecret(item.category)) &&
    !(item.subcategory && findSecret(item.subcategory))
  );
}

// -- validation step 5: near-duplicate rule (§5.5) -----------------------------

export function isCorrectionText(text: string): boolean {
  return /corrects earlier note:/i.test(text.replace(TAG_RE, ""));
}

const NEGATIONS = [
  "not",
  "never",
  "no",
  "cannot",
  "can't",
  "doesn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "won't",
  "without",
];

function numberSet(text: string): string {
  return (text.match(/\d+(?:\.\d+)?/g) ?? []).join(",");
}

function dateSet(text: string): string {
  return (text.match(/\d{4}-\d{2}-\d{2}/g) ?? []).join(",");
}

function negationSet(text: string): string {
  const lower = text.toLowerCase();
  return NEGATIONS.filter((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(lower);
  }).join(",");
}

/** True when the two texts differ in a number, a date, or a negation. */
export function differsInNumberDateOrNegation(a: string, b: string): boolean {
  return numberSet(a) !== numberSet(b) || dateSet(a) !== dateSet(b) || negationSet(a) !== negationSet(b);
}

export type NearDupAction = "save" | "correction" | "drop";

export interface NearDupDecision {
  action: NearDupAction;
  existingId?: string;
}

/**
 * The length-ratio rule of design §6.3 (amendment 12.3): "a first hit at
 * 0.90 or above counts as duplicate only when the candidate's length is
 * between half and twice the hit's length; outside that range require
 * 0.95, and outside four times never." In band [0.5, 2] the bare threshold
 * suffices; in (0.25, 0.5) and (2, 4) a near-identical 0.95 is required;
 * at or beyond four times either way the candidate is never a duplicate,
 * whatever the cosine — a long candidate that merely shares the hit's
 * first fact survives.
 */
export function lengthRatioAllowsDrop(
  candidateLen: number,
  hitLen: number,
  cos: number,
  threshold: number,
): boolean {
  if (hitLen <= 0) return cos >= 0.95;
  const ratio = candidateLen / hitLen;
  if (ratio >= 4 || ratio <= 0.25) return false; // outside four times: never
  const inBand = ratio >= 0.5 && ratio <= 2;
  return cos >= (inBand ? threshold : Math.max(threshold, 0.95));
}

/**
 * §4.4 step 5 with §5.5: below the threshold (or a lexical-only hit with no
 * cosine) save; at or above it save as a correction when the item is one or
 * materially differs; otherwise the length-ratio rule of §6.3 decides: drop
 * and record the existing id.
 */
export function nearDupDecision(itemText: string, hits: RecallHit[], threshold: number): NearDupDecision {
  const first = hits[0];
  if (!first) return { action: "save" };
  if (first.cos === "" || first.cos === "-") return { action: "save" };
  const cos = Number.parseFloat(first.cos);
  if (!Number.isFinite(cos) || cos < threshold) return { action: "save" };
  if (isCorrectionText(itemText)) return { action: "correction" };
  if (differsInNumberDateOrNegation(itemText, first.excerpt)) return { action: "correction" };
  if (!lengthRatioAllowsDrop(itemText.length, first.excerpt.length, cos, threshold)) return { action: "save" };
  return { action: "drop", existingId: first.memoryId };
}

export interface NearDupFetchOpts {
  /** Fetches the full text of a hit; may throw (the caller keeps the candidate). */
  fetchText?: (memoryId: string) => Promise<string>;
  log?: (line: string) => void;
}

/**
 * The §4.4 step 5 verdict with the fetch-first amendment of design §12.3:
 * when the first hit compares at or above the threshold and its excerpt is
 * cut (marked with the "…" at either end), the hit's full text is fetched before the
 * duplicate verdict — the differs-check and the length ratio both read the
 * fetched text. A failed fetch keeps the candidate and logs one line; it
 * never throws.
 */
export async function nearDupDecisionFetch(
  itemText: string,
  hits: RecallHit[],
  threshold: number,
  opts: NearDupFetchOpts = {},
): Promise<NearDupDecision> {
  const first = hits[0];
  if (!first) return { action: "save" };
  if (first.cos === "" || first.cos === "-") return { action: "save" };
  const cos = Number.parseFloat(first.cos);
  if (!Number.isFinite(cos) || cos < threshold) return { action: "save" };
  if (isCorrectionText(itemText)) return { action: "correction" };
  let compareText = first.excerpt;
  // The server marks a cut at either end with the "…" glyph (server.py
  // `_token_window_excerpt`): a leading or a trailing mark both mean the
  // excerpt is partial, so both trigger the fetch.
  const cut = first.excerpt.endsWith("…") || first.excerpt.startsWith("…");
  if (cut && opts.fetchText) {
    try {
      compareText = await opts.fetchText(first.memoryId);
    } catch (err) {
      // A failed fetch is not a duplicate: keep the candidate, log a line.
      opts.log?.(`extract near-dup fetch failed ${first.memoryId.slice(0, 8)}: ${String(err)}`);
      return { action: "save" };
    }
  }
  if (differsInNumberDateOrNegation(itemText, compareText)) return { action: "correction" };
  if (!lengthRatioAllowsDrop(itemText.length, compareText.length, cos, threshold)) return { action: "save" };
  return { action: "drop", existingId: first.memoryId };
}

/** Prepend `Corrects earlier note:` after the type tag when missing (§3.6). */
export function asCorrectionText(text: string): string {
  if (isCorrectionText(text)) return text;
  const match = TAG_RE.exec(text);
  if (match) return `[${match[1]}] Corrects earlier note: ${text.slice(match[0].length)}`;
  return `Corrects earlier note: ${text}`;
}

// -- queue files (step 6 + flush) ----------------------------------------------

/** One queued learning, one JSON line in pending.jsonl. */
export interface QueueLine {
  ts: string;
  session: string;
  project: string;
  type: string;
  text: string;
  source_uri: string;
  attempts: number;
  /** `provider/modelId` of the extractor, or `compaction` for a harvest. */
  extractor?: string;
  /** Save-time taxonomy (item 33); absent on rows queued before it. */
  topic?: string;
  category?: string;
  subcategory?: string;
}

function pendingFile(stateDir: string): string {
  return join(stateDir, "pending.jsonl");
}

/**
 * Read the queue. A line that does not parse is left out here, so one bad
 * line cannot cost the lines around it.
 */
export function readQueue(stateDir: string): QueueLine[] {
  let raw: string;
  try {
    raw = readFileSync(pendingFile(stateDir), "utf8");
  } catch {
    return [];
  }
  const lines: QueueLine[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as QueueLine;
      if (parsed && typeof parsed.text === "string" && typeof parsed.attempts === "number") lines.push(parsed);
    } catch {
      // skip the unparsable line; the file keeps it until the next rewrite
    }
  }
  return lines;
}

function rewriteQueue(stateDir: string, lines: QueueLine[]): void {
  // Temp file + rename: a rewrite killed mid-write cannot truncate
  // pending.jsonl, so the SIGKILL recovery of §4.2 still finds a complete
  // queue to drain.
  const body = lines.map((line) => JSON.stringify(line)).join("\n");
  const tmp = `${pendingFile(stateDir)}.tmp`;
  writeFileSync(tmp, body ? `${body}\n` : "");
  renameSync(tmp, pendingFile(stateDir));
}

/**
 * Identity of a queued line for merge purposes: everything but `attempts`,
 * which the flush raises on its own snapshot and writes back.
 */
function lineSig(line: QueueLine): string {
  const { attempts: _attempts, ...rest } = line;
  return JSON.stringify(rest);
}

/**
 * Rewrite pending.jsonl without the lines this flush resolved, merged into a
 * fresh re-read of the file: lines appended while the flush's saves ran (its
 * snapshot predates them) survive, and lines the flush resolved are dropped
 * even though the re-read still holds them. The read-modify-write is one
 * synchronous block, so it never interleaves with this process's appends.
 */
function rewriteQueueMerged(stateDir: string, kept: QueueLine[], resolved: Set<string>): void {
  const fresh = readQueue(stateDir);
  const merged: QueueLine[] = [];
  const seen = new Set<string>();
  for (const line of kept) {
    const sig = lineSig(line);
    if (!seen.has(sig)) {
      seen.add(sig);
      merged.push(line);
    }
  }
  for (const line of fresh) {
    const sig = lineSig(line);
    if (seen.has(sig) || resolved.has(sig)) continue;
    seen.add(sig);
    merged.push(line);
  }
  rewriteQueue(stateDir, merged);
}

export function appendQueueLine(stateDir: string, line: QueueLine): void {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(pendingFile(stateDir), `${JSON.stringify(line)}\n`);
}

function appendJsonl(file: string, obj: unknown): void {
  appendFileSync(file, `${JSON.stringify(obj)}\n`);
}

export interface FlushResult {
  saved: string[];
  kept: number;
  failed: number;
}

/** A `loci_save` reply: newline-joined memory ids, one per chunk. */
export function isMemoryIdList(text: string): boolean {
  return text
    .trim()
    .split(/\s+/)
    .every((id) => /^[0-9a-f]{16,}$/i.test(id));
}

/**
 * Send each queued line as one `loci_save` through the private client
 * (§4.4 flush): on a returned id, drop the line and record it in
 * saved.jsonl; on `error:` raise attempts and keep; after three attempts
 * move to failed.jsonl. Identical text replays without creating a duplicate
 * (§3.5), so a crash mid-flush is safe. Bounded by deadlineMs when given.
 */
export async function flushQueue(
  client: LociClient | null,
  stateDir: string,
  opts: { deadlineMs?: number; log?: (line: string) => void } = {},
): Promise<FlushResult> {
  const result: FlushResult = { saved: [], kept: 0, failed: 0 };
  if (!client || !client.isReady()) return result;
  const deadline = opts.deadlineMs !== undefined ? Date.now() + opts.deadlineMs : Number.POSITIVE_INFINITY;
  /** Signatures of lines this flush resolved; every rewrite subtracts them. */
  const resolved = new Set<string>();
  const lines = readQueue(stateDir);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (Date.now() > deadline) {
      result.kept += lines.length - i;
      break;
    }
    let outcome: "saved" | "retry" | "failed" = "retry";
    try {
      const args: Record<string, unknown> = {
        content: line.text,
        source_uri: line.source_uri,
        project: line.project,
      };
      // Forward the taxonomy fields only when defined (item 33): rows
      // queued before the change carry no keys at all, and an empty
      // string here would be a real argument, not an absent one.
      if (line.topic !== undefined) args.topic = line.topic;
      if (line.category !== undefined) args.category = line.category;
      if (line.subcategory !== undefined) args.subcategory = line.subcategory;
      const res = await client.callTool("loci_save", args);
      const text = res.text.trim();
      if (!res.isError && !text.startsWith("error:") && isMemoryIdList(text)) {
        outcome = "saved";
        const id = text.split(/\s+/)[0];
        appendJsonl(join(stateDir, "saved.jsonl"), { ...line, id, saved_at: new Date().toISOString() });
        result.saved.push(id);
        opts.log?.(`extract saved ${id.slice(0, 8)} (${line.type})`);
      } else if (text.startsWith("error:")) {
        opts.log?.(`extract save error: ${text.slice(0, 120)}`);
      }
    } catch (err) {
      opts.log?.(`extract save failed: ${String(err)}`);
    }
    if (outcome === "saved") {
      resolved.add(lineSig(line));
      lines.splice(i, 1);
      i -= 1;
    } else {
      line.attempts += 1;
      if (line.attempts >= 3) {
        outcome = "failed";
        resolved.add(lineSig(line));
        appendJsonl(join(stateDir, "failed.jsonl"), { ...line, failed_at: new Date().toISOString() });
        lines.splice(i, 1);
        i -= 1;
        result.failed += 1;
      } else {
        result.kept += 1;
      }
      rewriteQueueMerged(stateDir, lines, resolved);
    }
  }
  if (lines.length > 0 || result.saved.length > 0) rewriteQueueMerged(stateDir, lines, resolved);
  return result;
}

// -- machine-wide lock (§4.4) ---------------------------------------------------

const LOCK_STALE_MS = 15 * 60 * 1000;

/** True when a process with this pid is running (a lock holder that is alive). */
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process. EPERM: the process exists under another user.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Take the machine-wide extraction lock (§4.4): one extraction at a time
 * across concurrent sessions. A lock is stale when its holder's pid is gone
 * (a killed session) or when it is older than 15 minutes.
 */
export function acquireLock(stateDir: string): boolean {
  const file = join(stateDir, "extract.lock");
  try {
    mkdirSync(stateDir, { recursive: true });
    if (existsSync(file)) {
      const age = Date.now() - statSync(file).mtimeMs;
      let holderAlive = false;
      try {
        holderAlive = pidAlive(JSON.parse(readFileSync(file, "utf8")).pid);
      } catch {
        // unreadable lock: its age decides
      }
      if (age < LOCK_STALE_MS && holderAlive) return false; // a live worker holds the lock
    }
    writeFileSync(file, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(stateDir: string): void {
  try {
    unlinkSync(join(stateDir, "extract.lock"));
  } catch {
    // already gone
  }
}

// -- transcript slice (§4.4 input) ------------------------------------------------

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: string; text: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: string }).type === "text" &&
          typeof (block as { text?: string }).text === "string",
      )
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

/**
 * User and assistant text blocks only, each truncated to 2000 characters;
 * tool results excluded unless includeTools (then 500 characters each).
 * The total is capped at maxChars with the oldest messages dropped first.
 */
export function buildTranscriptSlice(
  entries: Array<Record<string, unknown>>,
  opts: { includeTools: boolean; maxChars: number },
): string {
  const parts: string[] = [];
  for (const entry of entries) {
    if (!entry || entry.type !== "message") continue;
    const message = entry.message as
      | { role?: string; content?: unknown; toolName?: string }
      | undefined;
    if (!message || typeof message.role !== "string") continue;
    if (message.role === "user" || message.role === "assistant") {
      const text = extractText(message.content).trim();
      if (text) parts.push(`${message.role}: ${text.slice(0, 2000)}`);
    } else if (message.role === "toolResult" && opts.includeTools) {
      const text = extractText(message.content).trim();
      if (text) parts.push(`tool ${message.toolName ?? "?"}: ${text.slice(0, 500)}`);
    }
  }
  let kept = parts.slice();
  if (kept.reduce((sum, part) => sum + part.length + 1, 0) > opts.maxChars) {
    // Over the cap: drop the oldest non-user text first; the user's own
    // statements carry the decisions and preferences, so they go last.
    for (const userLast of [false, true]) {
      let index = 0;
      while (kept.length > 1 && kept.reduce((sum, part) => sum + part.length + 1, 0) > opts.maxChars) {
        const drop = kept.findIndex((part, at) => at >= index && (userLast ? true : !part.startsWith("user: ")));
        if (drop < 0) break;
        kept.splice(drop, 1);
        index = drop;
      }
    }
  }
  return kept.join("\n");
}

/** Count user/assistant text messages in a slice (the §4.4 threshold). */
export function countTextMessages(entries: Array<Record<string, unknown>>): number {
  let count = 0;
  for (const entry of entries) {
    if (!entry || entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    if (extractText(message.content).trim()) count += 1;
  }
  return count;
}

// -- compaction harvest (§4.2, §4.4) ------------------------------------------------

const SECTION_TYPES: Array<[RegExp, KnownType]> = [
  [/key decisions/i, "decision"],
  [/constraints?\s*&?\s*preferences/i, "preference"],
  [/critical context/i, "ops-fact"],
];

/**
 * Feed the compaction summary's durable sections into extraction items.
 * Summaries are written by the session's own model and already contain
 * "Key Decisions" as `- **Decision**: rationale` bullets.
 */
export function harvestCompactionItems(summary: string): ExtractItem[] {
  if (typeof summary !== "string" || !summary) return [];
  const items: ExtractItem[] = [];
  let currentType: KnownType | null = null;
  for (const rawLine of summary.split("\n")) {
    const line = rawLine.trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      currentType = null;
      for (const [re, type] of SECTION_TYPES) {
        if (re.test(heading[1])) {
          currentType = type;
          break;
        }
      }
      continue;
    }
    if (!currentType) continue;
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const text = bullet[1].replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    if (text.length >= 20) items.push({ type: currentType, text, project: "", evidence: "" });
  }
  return items;
}

// -- the shared pipeline (steps 4-6) ------------------------------------------------

/** Project name for a save: the item's own, else the session's (§3.5). */
export function projectSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

export interface PipelineDeps {
  client: LociClient | null;
  stateDir: string;
  sessionId: string;
  project: string;
  /** `provider/modelId` of the extractor, or `compaction` for a harvest. */
  extractor: string;
  threshold: number;
  maxItems: number;
  log: (line: string) => void;
  /** Stop the near-duplicate checks once this epoch (ms) has passed. */
  deadlineMs?: number;
  /** Rule texts an item must not repeat (the system prompt, §4.4 step 3). */
  knownTexts?: string[];
}

export interface PipelineResult {
  queued: QueueLine[];
  dropped: number;
}

/**
 * Validation steps 4-6 for any candidate list (extraction or harvest):
 * secret gate, near-duplicate check, queue write. Survivors are appended to
 * pending.jsonl; `source_uri` follows the hook convention of §3.5,
 * `loci:///pi/<project>/<type>`, the same one the loci-store skill uses.
 */
export async function validateAndEnqueue(items: ExtractItem[], deps: PipelineDeps): Promise<PipelineResult> {
  const validated = validateItems(items, deps.maxItems, deps.knownTexts ?? [], deps.log);
  const queued: QueueLine[] = [];
  let dropped = items.length - validated.length;
  for (const item of validated) {
    if (!passesSecretGate(item)) {
      dropped += 1;
      deps.log(`extract dropped secret-gate ${item.type}`);
      continue;
    }
    let decision: NearDupDecision = { action: "save" };
    const client = deps.client;
    if (client && client.isReady() && (deps.deadlineMs === undefined || Date.now() < deps.deadlineMs)) {
      try {
        const res = await client.callTool("loci_recall", { query: item.text, k: 3, project: "" });
        decision = await nearDupDecisionFetch(item.text, parseRecallHits(res.text), deps.threshold, {
          log: deps.log,
          fetchText: async (memoryId) => {
            // The respawn-and-retry wrapper (index.ts callLoci) can outlive
            // the run's bound (§4.4), so the deadline is re-checked around
            // the fetch: one past it is not started, one that crosses it is
            // abandoned — the candidate is kept either way.
            const deadline = deps.deadlineMs;
            if (deadline !== undefined && Date.now() >= deadline) {
              throw new Error("extract deadline exceeded before dedupe fetch");
            }
            const fetchPromise = client.callTool("loci_fetch", { memory_id: memoryId }).then((fetched) => {
              const text = typeof fetched.text === "string" ? fetched.text : "";
              if (fetched.isError || text.startsWith("error:")) {
                throw new Error(text.slice(0, 120) || "loci_fetch error");
              }
              return text;
            });
            if (deadline === undefined) return fetchPromise;
            // A late rejection must not surface as unhandled once the race
            // below has been lost.
            fetchPromise.catch(() => {});
            const remaining = Math.max(0, deadline - Date.now());
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                fetchPromise,
                new Promise<never>((_, reject) => {
                  // The timer stays ref'd: it is bounded by the deadline and
                  // cleared in the finally, so it can never keep a run alive.
                  timer = setTimeout(
                    () => reject(new Error("extract deadline exceeded during dedupe fetch")),
                    remaining,
                  );
                }),
              ]);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          },
        });
      } catch (err) {
        // A failing dedupe check must not lose the learning: exact replays
        // are still deduplicated at save time (§3.5), so save and log.
        deps.log(`extract near-dup check failed: ${String(err)}`);
      }
    }
    if (decision.action === "drop") {
      dropped += 1;
      deps.log(`extract dropped near-dup existing=${decision.existingId?.slice(0, 8) ?? "?"} cos>=${deps.threshold}`);
      continue;
    }
    const text = decision.action === "correction" ? asCorrectionText(item.text) : item.text;
    const project = projectSlug(item.project ?? "") || deps.project;
    queued.push({
      ts: new Date().toISOString(),
      session: deps.sessionId,
      project,
      type: item.type,
      text,
      source_uri: `loci:///pi/${project}/${item.type}`,
      attempts: 0,
      extractor: deps.extractor,
      // Absent fields stay undefined — JSON drops undefined keys, so
      // rows queued without taxonomy serialize exactly like pre-33 rows.
      topic: item.topic,
      category: item.category,
      subcategory: item.subcategory,
    });
  }
  for (const line of queued) appendQueueLine(deps.stateDir, line);
  return { queued, dropped };
}