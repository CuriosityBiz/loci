// extract.test.mjs — the pure logic of orca-loci-memory under the Node test runner.
//
// Plan 2026-12-22 §4.4: the JSON parsing of the extractor output, the
// validation steps 2-3, the near-duplicate rule of §5.5, the compaction
// harvest, the transcript slice, the queue files and the flush. Run:
// node --test extensions/orca-loci-memory/extract.test.mjs
// extract.ts is erasable TypeScript only, so Node 22.18+ loads it directly.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LociClient } from "./loci-client.ts";

import {
  acquireLock,
  appendQueueLine,
  asCorrectionText,
  buildTranscriptSlice,
  countTextMessages,
  differsInNumberDateOrNegation,
  flushQueue,
  harvestCompactionItems,
  isCorrectionText,
  isMemoryIdList,
  nearDupDecision,
  nearDupDecisionFetch,
  parseExtractJson,
  projectSlug,
  repeatsKnownText,
  readQueue,
  releaseLock,
  validateItems,
  validateAndEnqueue,
  passesSecretGate,
} from "./extract.ts";

const ITEM = (over = {}) => ({
  type: "decision",
  text: `[decision] The deploy retry count for the loci server is 3 attempts.`,
  project: "loci",
  evidence: "server.py",
  ...over,
});

// -- JSON parsing (validation step 1) ------------------------------------------

test("parseExtractJson reads a bare array", () => {
  const out = parseExtractJson('[{"type":"decision","text":"x"}]');
  assert.deepEqual(out, [{ type: "decision", text: "x" }]);
  assert.deepEqual(parseExtractJson("[]"), []);
});

test("parseExtractJson finds the array inside prose and code fences", () => {
  const out = parseExtractJson(
    'Sure, here is the extraction:\n```json\n[{"type":"ops-fact","text":"y"}]\n```\nHope that helps.',
  );
  assert.deepEqual(out, [{ type: "ops-fact", text: "y" }]);
});

test("parseExtractJson survives brackets and escapes inside strings", () => {
  const out = parseExtractJson(
    'prefix [note] then [{"type":"decision","text":"we said \\"go [now]\\" and } not {"}] done',
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'we said "go [now]" and } not {');
});

test("parseExtractJson scans past a balanced block that is not the array", () => {
  const out = parseExtractJson('the list [a, b] is wrong; the real one is [{"type":"how-to","text":"z"}]');
  assert.deepEqual(out, [{ type: "how-to", text: "z" }]);
});

test("parseExtractJson returns null when no array is present or valid", () => {
  assert.equal(parseExtractJson("no array here"), null);
  assert.equal(parseExtractJson('{"type":"decision"}'), null);
  assert.equal(parseExtractJson('[{"type":'), null); // unbalanced to the end
  assert.equal(parseExtractJson("[not json]"), null);
  assert.equal(parseExtractJson(undefined), null);
});

// -- validation steps 2-3 --------------------------------------------------------

test("validateItems keeps known types, caps, and prefixes the type tag", () => {
  const items = validateItems(
    [
      { type: "decision", text: "The deploy retry count for the loci server is 3 attempts." },
      { type: "made-up-type", text: "An unknown type is dropped entirely from the batch." },
      { type: "ops-fact", text: "short" }, // below 40 characters
    ],
    8,
  );
  assert.equal(items.length, 1);
  assert.match(items[0].text, /^\[decision\] /);
});

test("validateItems caps the survivors at maxItems", () => {
  const raw = Array.from({ length: 12 }, (_, i) => ({
    type: "ops-fact",
    text: `The server ${i} listens on a port number that differs per item.`,
  }));
  assert.equal(validateItems(raw, 5).length, 5);
});

test("validateItems drops rule restatements and mentions of the prompt", () => {
  const items = validateItems(
    [
      { type: "decision", text: "Never save secrets or credentials, and keep each save self-contained." },
      { type: "decision", text: "The extractor prompt asks for a json array of at most eight objects." },
      ITEM(),
    ],
    8,
  );
  assert.equal(items.length, 1);
});

test("repeatsKnownText needs two shared three-word runs with a known text", () => {
  const rule = "The memory store rejects credentials at write time and never accepts them.";
  assert.equal(repeatsKnownText("We confirmed the memory store rejects credentials at write time.", [rule]), true);
  assert.equal(repeatsKnownText("The deploy retry count for the loci server is 3 attempts.", [rule]), false);
  assert.equal(repeatsKnownText("anything", []), false);
});

// -- validation step 4: the secret gate ------------------------------------------

test("passesSecretGate rejects a secret in the text or the evidence", () => {
  assert.equal(passesSecretGate(ITEM({ text: "[decision] the key sk-E2EFAKEKEY0123456789 is the sandbox key" })), false);
  assert.equal(passesSecretGate(ITEM({ evidence: "postgres://deploy:secretpw@db/loci" })), false);
  assert.equal(passesSecretGate(ITEM()), true);
});

test("passesSecretGate scans the save-time taxonomy fields (item 33)", () => {
  // A secret in topic, category or subcategory fails the gate exactly
  // like one in text or evidence: the extractor never queues it.
  assert.equal(passesSecretGate(ITEM({ topic: "api key sk-E2EFAKEKEY0123456789 for the sandbox" })), false);
  assert.equal(passesSecretGate(ITEM({ category: "postgres://deploy:secretpw@db/loci" })), false);
  assert.equal(passesSecretGate(ITEM({ subcategory: "api key sk-E2EFAKEKEY0123456789" })), false);
  // Clean taxonomy fields pass, and absent fields never block.
  assert.equal(
    passesSecretGate(ITEM({ topic: "loci-decision", category: "ops", subcategory: "vectors" })),
    true,
  );
});

// -- validation step 5: the near-duplicate rule (§5.5) ----------------------------

const hit = (over = {}) => ({
  memoryId: "a".repeat(64),
  score: "0.91",
  cos: "0.9494",
  topic: "uncategorized",
  project: "loci",
  createdAt: "2026-12-22T00:00:00+00:00",
  excerpt: "[decision] The deploy retry count for the loci server is 3 attempts.",
  ...over,
});

test("nearDupDecision saves when there is no hit or the cosine is below the threshold", () => {
  assert.deepEqual(nearDupDecision(ITEM().text, [], 0.9), { action: "save" });
  assert.equal(nearDupDecision(ITEM().text, [hit({ cos: "0.5" })], 0.9).action, "save");
  assert.equal(nearDupDecision(ITEM().text, [hit({ cos: "-" })], 0.9).action, "save"); // lexical-only
  assert.equal(nearDupDecision(ITEM().text, [hit({ cos: "" })], 0.9).action, "save"); // pre-LC.1
});

test("nearDupDecision drops a near-duplicate and names the existing id", () => {
  const decision = nearDupDecision(ITEM().text, [hit()], 0.9);
  assert.deepEqual(decision, { action: "drop", existingId: "a".repeat(64) });
});

test("nearDupDecision saves a correction when the item says so or differs materially", () => {
  assert.equal(nearDupDecision("[decision] Corrects earlier note: the retry count is 5.", [hit()], 0.9).action, "correction");
  assert.equal(nearDupDecision("[decision] The deploy retry count for the loci server is 5 attempts.", [hit()], 0.9).action, "correction");
  assert.equal(nearDupDecision("[decision] The deploy retry count for the loci server is 3 attempts, not 5.", [hit()], 0.9).action, "correction");
});

test("asCorrectionText prepends after the type tag and never double-prepends", () => {
  assert.equal(
    asCorrectionText("[decision] The deploy retry count for the loci server is 5 attempts."),
    "[decision] Corrects earlier note: The deploy retry count for the loci server is 5 attempts.",
  );
  assert.equal(asCorrectionText("Corrects earlier note: x"), "Corrects earlier note: x");
  assert.equal(asCorrectionText("plain text without a tag"), "Corrects earlier note: plain text without a tag");
  assert.equal(isCorrectionText("[decision] Corrects earlier note: x"), true);
  assert.equal(isCorrectionText("[decision] x"), false);
});

test("differsInNumberDateOrNegation reads numbers, dates and negations", () => {
  assert.equal(differsInNumberDateOrNegation("count is 3", "count is 5"), true);
  assert.equal(differsInNumberDateOrNegation("on 2026-12-22 we decided", "on 2026-12-23 we decided"), true);
  assert.equal(differsInNumberDateOrNegation("we will use it", "we will not use it"), true);
  assert.equal(differsInNumberDateOrNegation("count is 3", "count is 3"), false);
});

// -- the 1000-character raise (design §6.1, §6.3, §12.3 — item 40) ------------------

// A realistic 903-character candidate: survives validation, trips no rule
// phrase, transient pattern, or secret gate.
const LONG_FACT =
  "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the feat/wiki-caps branch from origin and rebase it onto main, then run the node test suite for the extension and the uv pytest suite for the server, then reinstall the two tools with uv tool install --reinstall, and finally restart the running pi session so the new server binary is picked up. A session left running on the old binary keeps the old tool definitions until it restarts, which is why the restart is the last step and not an optional one. The rebase step refuses to run when the branch has conflicts, so conflicts are resolved by hand before the test step begins. The whole procedure takes about three minutes on the work machine. The four steps run in order, and a failure in any step stops the deploy until the step is fixed by hand and the procedure is run again from the start on the same machine.";

test("a ~900-character candidate survives validation (the 1000-char raise)", () => {
  assert.ok(LONG_FACT.length >= 850 && LONG_FACT.length <= 1000, `length ${LONG_FACT.length}`);
  const items = validateItems([{ type: "ops-fact", text: LONG_FACT }], 8);
  assert.equal(items.length, 1);
  assert.equal(items[0].text, LONG_FACT); // the tag is already present
});

// The three drop-list phrases of the 1000-char rule, each tested on its
// own: an item must carry exactly one phrase so a drop can only be the
// phrase under test (isRuleRestatement matches by substring).

test("the 'at most 1000' drop-list phrase is dropped", () => {
  const text = "Target at most 1000 per memory item, with the hard cap kept at 4000 by the extension guard.";
  assert.ok(text.includes("at most 1000"));
  assert.ok(!text.includes("≤1000") && !text.includes("1000 characters"));
  const items = validateItems([{ type: "preference", text }], 8);
  assert.equal(items.length, 0);
});

test("the '≤1000' drop-list phrase is dropped", () => {
  const text = "The save target is now ≤1000, raised from the old value on 2026-12-26.";
  assert.ok(text.includes("≤1000"));
  assert.ok(!text.includes("at most 1000") && !text.includes("1000 characters"));
  const items = validateItems([{ type: "ops-fact", text }], 8);
  assert.equal(items.length, 0);
});

test("the '1000 characters' drop-list phrase is dropped", () => {
  const text = "Each memory may carry 1000 characters before the extension guard trims it.";
  assert.ok(text.includes("1000 characters"));
  assert.ok(!text.includes("at most 1000") && !text.includes("≤1000"));
  const items = validateItems([{ type: "ops-fact", text }], 8);
  assert.equal(items.length, 0);
});

test("validateItems logs an oversize item over 1200 characters and keeps it", () => {
  const lines = [];
  const big = "[ops-fact] The deploy procedure runs in steps on the work machine and the note grows long. ".repeat(20).trim();
  assert.ok(big.length > 1200, `length ${big.length}`);
  const items = validateItems([{ type: "ops-fact", text: big }], 8, [], (line) => lines.push(line));
  assert.equal(items.length, 1);
  assert.deepEqual(lines, [`extract oversize ${big.length}`]);
  const short = validateItems([ITEM()], 8, [], (line) => lines.push(line));
  assert.equal(short.length, 1);
  assert.equal(lines.length, 1); // the short item logged nothing
});

test("the length-ratio rule drops in-band at the threshold and outside only at 0.95", () => {
  const excerpt = "h".repeat(100);
  const at = (len, cos) => nearDupDecision("c".repeat(len), [hit({ excerpt, cos })], 0.9).action;
  // In band [0.5, 2]: the bare threshold (0.90) suffices.
  assert.equal(at(50, "0.90"), "drop"); // 0.5x
  assert.equal(at(200, "0.90"), "drop"); // 2x
  assert.equal(at(100, "0.89"), "save"); // below the threshold at all
  // Outside the band but within four times: a near-identical 0.95 is required.
  assert.equal(at(300, "0.94"), "save"); // 3x at 0.94
  assert.equal(at(300, "0.95"), "drop"); // 3x at 0.95
  assert.equal(at(30, "0.94"), "save"); // 0.3x at 0.94
  assert.equal(at(30, "0.95"), "drop"); // 0.3x at 0.95
});

test("a candidate at or beyond four times the hit never drops, whatever the cosine", () => {
  const excerpt = "h".repeat(100);
  const at = (len, cos) => nearDupDecision("c".repeat(len), [hit({ excerpt, cos })], 0.9).action;
  // "outside four times never" (design §6.3/§12.3): 4x and 8x stay even at 0.96.
  assert.equal(at(400, "0.96"), "save");
  assert.equal(at(800, "0.96"), "save");
  // The mirror side: a quarter or less of the hit never drops either.
  assert.equal(at(25, "0.96"), "save");
});

test("nearDupDecisionFetch fetches only a cut excerpt", async () => {
  let fetches = 0;
  const opts = {
    fetchText: async () => {
      fetches += 1;
      return ITEM().text; // the fetched full text of the hit
    },
  };
  // The excerpt is the full text (not cut): no fetch, in-band drop.
  const decision = await nearDupDecisionFetch(
    ITEM().text,
    [hit({ excerpt: "[decision] The deploy retry count for the loci server is 3 attempts." })],
    0.9,
    opts,
  );
  assert.deepEqual(decision, { action: "drop", existingId: "a".repeat(64) });
  assert.equal(fetches, 0);
  // A cut head is a cut too: the leading "…" marker triggers the fetch.
  const headDecision = await nearDupDecisionFetch(
    ITEM().text,
    [hit({ excerpt: "…" + ITEM().text })],
    0.9,
    opts,
  );
  assert.deepEqual(headDecision, { action: "drop", existingId: "a".repeat(64) });
  assert.equal(fetches, 1); // the head-cut excerpt fetched exactly once
});

test("a cut excerpt triggers one fetch and keeps the candidate when the full text differs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "a".repeat(64);
  const cutExcerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the feat/wiki-caps branch from origin and rebase it onto main, then run the node test suite for the extension and the uv pytest suite";
  const excerpt = cutExcerpt + "…"; // the server's cut marker
  assert.ok(excerpt.length <= 241 && excerpt.endsWith("…"));
  const fullText =
    cutExcerpt +
    ", then restart the running pi session so the new server binary is picked up. The verification deploy uses 5 retry attempts, raised from 3 on 2026-12-26 after the flaky port test was fixed.";
  const fetchCalls = [];
  const client = {
    isReady: () => true,
    async callTool(name, args) {
      if (name === "loci_recall") {
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      if (name === "loci_fetch") {
        fetchCalls.push(args);
        return { text: fullText, isError: false };
      }
      return { text: "error: unexpected tool", isError: true };
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    log: (line) => logs.push(line),
  });
  // The excerpt shares the first fact, but the fetched text differs in
  // numbers: the candidate is kept as a correction, never dropped.
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.ok(result.queued[0].text.startsWith("[ops-fact] Corrects earlier note:"));
  assert.deepEqual(fetchCalls, [{ memory_id: hitId }]); // exactly one fetch
  assert.deepEqual(logs, []);
});

test("a failed fetch keeps the candidate and logs one line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "b".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      return { text: "error: server down", isError: true };
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    log: (line) => logs.push(line),
  });
  // A failed fetch is not a duplicate: the candidate is kept, one line logged.
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].startsWith("extract near-dup fetch failed"), logs[0]);
});

test("a fetch error reply keeps the candidate and logs one line", async () => {
  // The server's plain error shape: isError false, text starting with
  // "error:" (e.g. an unknown memory id).
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "b".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      return { text: "error: unknown memory id bbbbbbbb", isError: false };
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    log: (line) => logs.push(line),
  });
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].startsWith("extract near-dup fetch failed"), logs[0]);
  assert.ok(logs[0].includes("unknown memory id"), logs[0]);
});

test("a rejecting client keeps the candidate and logs one line", async () => {
  // callTool rejects between recall and fetch (the server died).
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "b".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      throw new Error("loci server exited");
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    log: (line) => logs.push(line),
  });
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].startsWith("extract near-dup fetch failed"), logs[0]);
  assert.ok(logs[0].includes("loci server exited"), logs[0]);
});

test("a hanging fetch is cut by the client timeout and keeps the candidate", async () => {
  // The real LociClient against a server that answers the handshake and
  // the recall but never answers the fetch: the per-call timeout rejects,
  // the candidate is kept, one log line, no throw. Production wraps the
  // client in one respawn-and-retry; the rejection path is identical.
  const dir = mkdtempSync(join(tmpdir(), "loci-hang-"));
  const hitId = "c".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const recallText = `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`;
  const server = join(dir, "hang-server.mjs");
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
const recall = ${JSON.stringify(recallText)};
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "hang", version: "1" } });
  } else if (msg.method === "tools/call" && msg.params && msg.params.name === "loci_recall") {
    reply({ content: [{ type: "text", text: recall }] });
  }
  // loci_fetch and anything else: never answered — the client times out.
});
`,
  );
  const mcpJson = join(dir, "mcp.json");
  writeFileSync(
    mcpJson,
    JSON.stringify({ mcpServers: { loci: { command: process.execPath, args: [server] } } }),
  );
  const client = new LociClient({ mcpJson, db: join(dir, "unused.db"), timeoutMs: 500 });
  const logs = [];
  let result;
  try {
    await client.start();
    result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
      client,
      stateDir: dir,
      sessionId: "sess-1",
      project: "loci",
      extractor: "test",
      threshold: 0.9,
      maxItems: 8,
      log: (line) => logs.push(line),
    });
  } finally {
    client.close();
  }
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].startsWith("extract near-dup fetch failed"), logs[0]);
  assert.ok(logs[0].includes("timed out"), logs[0]);
});

test("the dedupe fetch is not started once the run deadline has passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "d".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const fetchCalls = [];
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        await new Promise((resolve) => setTimeout(resolve, 80)); // the recall eats the deadline
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      fetchCalls.push(name);
      return { text: "unused", isError: false };
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    deadlineMs: Date.now() + 40,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(fetchCalls, []); // the fetch was never started
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("deadline exceeded"), logs[0]);
});

test("a dedupe fetch that outlives the run deadline is abandoned, candidate kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const hitId = "e".repeat(64);
  const excerpt =
    "[ops-fact] The loci deploy procedure runs in four steps on the work machine: first pull the branch and rebase it onto main before the test suite runs…";
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        return {
          text: `1. ${hitId} score=0.95 cos=0.94 topic=uncategorized project=loci created_at=2026-12-26T00:00:00+00:00\n   ${excerpt}`,
          isError: false,
        };
      }
      return new Promise(() => {}); // the fetch never settles
    },
  };
  const logs = [];
  const result = await validateAndEnqueue([ITEM({ type: "ops-fact", text: LONG_FACT })], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "test",
    threshold: 0.9,
    maxItems: 8,
    deadlineMs: Date.now() + 150,
    log: (line) => logs.push(line),
  });
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 0);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("deadline exceeded during"), logs[0]);
});

// -- the compaction harvest (§4.2) -------------------------------------------------

test("harvestCompactionItems reads the durable sections only", () => {
  const summary = [
    "# Session summary",
    "## Key Decisions",
    "- **Use Lemonade for extraction**: it keeps the transcript local",
    "- short",
    "## Constraints & Preferences",
    "- **No cloud briefings**: the owner asked for local-only content",
    "## Critical Context",
    "- The loci server runs from ~/.local/share/loci",
    "## Other",
    "- **Something**: outside the durable sections and ignored",
  ].join("\n");
  const items = harvestCompactionItems(summary);
  assert.deepEqual(
    items.map((item) => item.type),
    ["decision", "preference", "ops-fact"],
  );
  assert.equal(items[0].text, "Use Lemonade for extraction: it keeps the transcript local");
  assert.deepEqual(harvestCompactionItems(""), []);
});

// -- the transcript slice (§4.4 input) ----------------------------------------------

const msg = (role, text) => ({ type: "message", message: { role, content: [{ type: "text", text }] } });

test("buildTranscriptSlice keeps user and assistant text, truncates, and can drop tools", () => {
  const entries = [
    msg("user", "u".repeat(3000)),
    { type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "t".repeat(900) }] } },
    msg("assistant", "a short answer"),
  ];
  const without = buildTranscriptSlice(entries, { includeTools: false, maxChars: 24000 });
  assert.equal(without.includes("tool bash:"), false);
  assert.match(without, /^user: u+/);
  assert.ok(without.split("\n")[0].length <= "user: ".length + 2000);
  const withTools = buildTranscriptSlice(entries, { includeTools: true, maxChars: 24000 });
  assert.ok(withTools.includes("tool bash: "));
});

test("buildTranscriptSlice drops the oldest assistant text first under the cap", () => {
  const entries = [
    msg("user", "u1"),
    msg("assistant", "a".repeat(100)),
    msg("assistant", "b".repeat(100)),
  ];
  const slice = buildTranscriptSlice(entries, { includeTools: false, maxChars: 50 });
  assert.equal(slice, "user: u1");
});

test("countTextMessages counts user and assistant text only", () => {
  const entries = [
    msg("user", "hi"),
    msg("assistant", "hello"),
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "x" }] } },
    msg("user", "   "),
    { type: "custom", customType: "loci-memory-brief" },
  ];
  assert.equal(countTextMessages(entries), 2);
});

// -- the queue files (step 6 + flush) ------------------------------------------------

const fakeClient = (replies) => ({
  isReady: () => true,
  async callTool() {
    return replies.length > 0 ? replies.shift() : { text: "error: out of replies", isError: true };
  },
});

const queuedLine = (over = {}) => ({
  ts: "2026-12-22T00:00:00.000Z",
  session: "sess-1",
  project: "loci",
  type: "decision",
  text: "[decision] The deploy retry count for the loci server is 3 attempts.",
  source_uri: "loci:///pi/loci/decision",
  attempts: 0,
  extractor: "Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom",
  ...over,
});

test("appendQueueLine and readQueue round-trip and skip unparsable lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  appendQueueLine(dir, queuedLine());
  appendQueueLine(dir, queuedLine({ text: "[ops-fact] second line" }));
  writeFileSync(join(dir, "pending.jsonl"), readFileSync(join(dir, "pending.jsonl"), "utf8") + "not json\n");
  const lines = readQueue(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].text, "[ops-fact] second line");
  assert.deepEqual(readQueue(join(dir, "missing")), []);
});

test("queue rows carry taxonomy fields; absent ones stay absent (item 33, F8)", () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  appendQueueLine(dir, queuedLine({ topic: "loci-decision", category: "ops", subcategory: "vectors" }));
  // A row with no taxonomy serialises without the keys at all — the
  // exact shape pre-33 rows had, so lineSig stays stable across the
  // change (undefined, never "").
  appendQueueLine(dir, queuedLine({ text: "[ops-fact] legacy row shape" }));
  const lines = readQueue(dir);
  assert.equal(lines[0].topic, "loci-decision");
  assert.equal(lines[0].category, "ops");
  assert.equal(lines[0].subcategory, "vectors");
  assert.ok(!("topic" in lines[1]));
  assert.ok(!("category" in lines[1]));
  const raw = readFileSync(join(dir, "pending.jsonl"), "utf8").trim().split("\n");
  assert.ok(!raw[1].includes("topic"), raw[1]);
  assert.ok(!raw[1].includes("category"), raw[1]);
});

test("flushQueue saves a line, records it in saved.jsonl, and keeps erroring lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  appendQueueLine(dir, queuedLine());
  appendQueueLine(dir, queuedLine({ text: "[ops-fact] will error first" }));
  const client = fakeClient([
    { text: `${"b".repeat(64)}\n`, isError: false },
    { text: "error: embedding unavailable", isError: true },
  ]);
  const result = await flushQueue(client, dir, {});
  assert.deepEqual(result.saved, ["b".repeat(64)]);
  assert.equal(result.kept, 1);
  const saved = JSON.parse(readFileSync(join(dir, "saved.jsonl"), "utf8"));
  assert.equal(saved.id, "b".repeat(64));
  assert.equal(saved.extractor, "Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom");
  const pending = readQueue(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 1);
});

test("flushQueue moves a line to failed.jsonl after three attempts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  appendQueueLine(dir, queuedLine());
  const client = fakeClient([
    { text: "error: down", isError: true },
    { text: "error: down", isError: true },
    { text: "error: down", isError: true },
  ]);
  await flushQueue(client, dir, {});
  await flushQueue(client, dir, {});
  const result = await flushQueue(client, dir, {});
  assert.equal(result.failed, 1);
  assert.deepEqual(readQueue(dir), []);
  const failed = JSON.parse(readFileSync(join(dir, "failed.jsonl"), "utf8"));
  assert.equal(failed.attempts, 3);
});

test("flushQueue honours its deadline and leaves the rest queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  for (let i = 0; i < 3; i++) appendQueueLine(dir, queuedLine({ text: `[ops-fact] line ${i}` }));
  const result = await flushQueue(fakeClient([]), dir, { deadlineMs: -1 });
  assert.deepEqual(result.saved, []);
  assert.equal(result.kept, 3);
  assert.equal(readQueue(dir).length, 3);
});

test("flushQueue keeps a line appended while its saves run (merge, no lost append)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  appendQueueLine(dir, queuedLine({ text: "[decision] saves at once" }));
  appendQueueLine(dir, queuedLine({ text: "[ops-fact] errors out" }));
  const client = {
    isReady: () => true,
    async callTool(_name, args) {
      // Another session's extraction appends to the shared queue between
      // the flush's snapshot read and its rewrites.
      if (String(args.content).includes("saves at once")) {
        appendQueueLine(dir, queuedLine({ text: "[ops-fact] appended while flushing" }));
        return { text: `${"b".repeat(64)}\n`, isError: false };
      }
      return { text: "error: embedding unavailable", isError: true };
    },
  };
  const result = await flushQueue(client, dir, {});
  assert.deepEqual(result.saved, ["b".repeat(64)]);
  const left = readQueue(dir).map((line) => line.text);
  assert.ok(left.includes("[ops-fact] appended while flushing"), left);
  assert.ok(left.includes("[ops-fact] errors out"), left);
  assert.ok(!left.includes("[decision] saves at once"), left);
  assert.ok(!existsSync(join(dir, "pending.jsonl.tmp")), "the temp file must be renamed away");
});

test("flushQueue forwards taxonomy fields only when defined (item 33, F8)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  // Row 1: a post-33 row with a topic but no category/subcategory.
  // Row 2: a pre-33-shaped row (keys absent entirely).
  appendQueueLine(dir, queuedLine({ topic: "loci-decision" }));
  appendQueueLine(dir, queuedLine({ text: "[ops-fact] legacy row, no taxonomy keys" }));
  const calls = [];
  const client = {
    isReady: () => true,
    async callTool(name, args) {
      calls.push({ name, args });
      return { text: `${"a".repeat(64)}\n`, isError: false };
    },
  };
  const result = await flushQueue(client, dir, {});
  assert.equal(result.saved.length, 2);
  const saves = calls.filter((c) => c.name === "loci_save");
  assert.equal(saves.length, 2);
  assert.equal(saves[0].args.topic, "loci-decision");
  assert.ok(!("category" in saves[0].args), "undefined fields must not be forwarded");
  assert.ok(!("subcategory" in saves[0].args), "undefined fields must not be forwarded");
  assert.ok(!("topic" in saves[1].args), "legacy rows forward no taxonomy at all");
  assert.ok(!("category" in saves[1].args));
  assert.ok(!("subcategory" in saves[1].args));
});

test("isMemoryIdList accepts hex ids and rejects prose", () => {
  assert.equal(isMemoryIdList(`${"a".repeat(64)}\n${"b".repeat(16)}`), true);
  assert.equal(isMemoryIdList("error: nope"), false);
  assert.equal(isMemoryIdList(""), false);
});

// -- the machine-wide lock (§4.4) ------------------------------------------------------

test("acquireLock takes the lock, refuses while a live holder keeps it, and releases", () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  assert.equal(acquireLock(dir), true);
  assert.equal(acquireLock(dir), false); // this process still holds it
  releaseLock(dir);
  assert.equal(acquireLock(dir), true);
  releaseLock(dir);
});

test("acquireLock takes over a lock whose holder is gone or stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  writeFileSync(join(dir, "extract.lock"), JSON.stringify({ pid: 999999999, time: new Date().toISOString() }));
  assert.equal(acquireLock(dir), true); // the pid is gone
  releaseLock(dir);
  writeFileSync(join(dir, "extract.lock"), JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
  const past = new Date(Date.now() - 20 * 60 * 1000);
  utimesSync(join(dir, "extract.lock"), past, past);
  assert.equal(acquireLock(dir), true); // older than 15 minutes
  releaseLock(dir);
});

// -- the shared pipeline (steps 4-6) ----------------------------------------------------

test("validateAndEnqueue queues survivors with the §3.5 source_uri and drops secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const result = await validateAndEnqueue(
    [
      ITEM(),
      ITEM({ text: "[decision] the key sk-E2EFAKEKEY0123456789 is the sandbox key for the store" }),
    ],
    {
      client: null,
      stateDir: dir,
      sessionId: "sess-1",
      project: "loci",
      extractor: "compaction",
      threshold: 0.9,
      maxItems: 8,
      log: () => {},
    },
  );
  assert.equal(result.queued.length, 1);
  assert.equal(result.dropped, 1);
  const line = readQueue(dir)[0];
  assert.equal(line.source_uri, "loci:///pi/loci/decision");
  assert.equal(line.project, "loci");
  assert.equal(line.extractor, "compaction");
});

test("validateAndEnqueue carries the save-time taxonomy onto the queue row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const result = await validateAndEnqueue(
    [ITEM({ topic: "loci-decision", category: "ops", subcategory: "vectors" })],
    {
      client: null,
      stateDir: dir,
      sessionId: "sess-1",
      project: "loci",
      extractor: "compaction",
      threshold: 0.9,
      maxItems: 8,
      log: () => {},
    },
  );
  assert.equal(result.queued.length, 1);
  const line = readQueue(dir)[0];
  assert.equal(line.topic, "loci-decision");
  assert.equal(line.category, "ops");
  assert.equal(line.subcategory, "vectors");
});

test("validateAndEnqueue records a near-duplicate drop through the client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loci-extract-"));
  const client = {
    isReady: () => true,
    async callTool(name) {
      if (name === "loci_recall") {
        return {
          text: `1. ${"a".repeat(64)} score=0.95 cos=0.9494 topic=uncategorized project=loci created_at=2026-12-22T00:00:00+00:00\n   [decision] The deploy retry count for the loci server is 3 attempts.`,
          isError: false,
        };
      }
      return { text: "", isError: true };
    },
  };
  const result = await validateAndEnqueue([ITEM()], {
    client,
    stateDir: dir,
    sessionId: "sess-1",
    project: "loci",
    extractor: "Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom",
    threshold: 0.9,
    maxItems: 8,
    log: () => {},
  });
  assert.equal(result.queued.length, 0);
  assert.equal(result.dropped, 1);
  assert.deepEqual(readQueue(dir), []);
});

test("projectSlug lowercases and trims to a path-safe name", () => {
  assert.equal(projectSlug("Loci Repo!"), "loci-repo");
  assert.equal(projectSlug("  "), "");
  assert.equal(projectSlug("a".repeat(80)).length, 64);
});