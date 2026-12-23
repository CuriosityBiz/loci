// guard.test.mjs — the secret gate of orca-loci-memory under the Node test runner.
//
// Plan 2026-12-22 §4.6, §7 LS.4: 28 fixtures, 19 that must block and 9 that
// must pass. Run: node --test extensions/orca-loci-memory/guard.test.mjs
// guard.ts is erasable TypeScript only, so Node 22.18+ loads it directly.
import assert from "node:assert/strict";
import { test } from "node:test";

import { findSecret, redact, SAVE_CAP_CHARS, saveGateDecision } from "./guard.ts";

/** [expected kind, text]: one fixture per pattern family plus the entropy rule. */
const BLOCKED = [
  ["private-key", "signing key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7f"],
  ["token", "api key sk-E2EFAKEKEY0123456789 for the sandbox"],
  ["token", "token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 has repo scope"],
  ["token", "AWS key AKIAIOSFODNN7EXAMPLE belongs to the ci role"],
  ["token", "bot token xoxb-123456789012-abcdefghijklmnop"],
  ["token", "glpat-abcdefghijklmnopqrst is the deploy token"],
  ["credential-assignment", "password=hunter2secret please"],
  ["credential-assignment", 'API_KEY: "abcdefghijklmnop" in the environment file'],
  ["bearer", "authorization: bearerabcdefghijklmnop is in the header"],
  ["url-credentials", "postgres://deploy:secretpw@db.internal.example.com/loci"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"],
  ["high-entropy", "the activation code x7Hq2Lp9Rt4Vw8Zn3Kd6Mb1Qy5Ce0FgHu arrived by mail"],
  // Assignment forms with a name prefix (review rung, glm-5.4): the old `\b`
  // let these through unredacted.
  ["credential-assignment", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
  ["credential-assignment", "DATABASE_PASSWORD=hunter2secret"],
  ["credential-assignment", "SECRET_KEY=abc123defghi"],
  ["credential-assignment", "MY_API_KEY=abcdefghijklmnopqrstuvwx"],
  ["credential-assignment", "MAIL_PASSWORD: hunter2secret"],
  // URL credentials: the empty-user Redis form and a capitalised scheme.
  ["url-credentials", "redis://:pw@cache.internal:6379/0"],
  ["url-credentials", "Postgres://deploy:secretpw@db/x"],
];

/** Text that carries no secret: paths, hashes, ids, a host with a port, a save. */
const ALLOWED = [
  "/home/trooteye/workspace/loci/src/loci/server.py",
  "9e9ef018d64e0c11e5490a49cefa8ab70cd13b8d15890253d2d61334ee95eb7b",
  "01a29c85-149f-717d-b905-8eb4981d3b2d",
  "Lemonade server listens on http://127.0.0.1:13305/v1 and embeds with Qwen3-Embedding-0.6B-GGUF",
  "loci:///pi/loci/decision",
  "branch nkanish2002/finish-ls2-ls3 at d379f7a",
  "[ops-fact] The retry knob for the e2e harness is 3 attempts (E2E-7f3a).",
  "LOCI_MEMORY_HOOKS=all LOCI_MEMORY_EXTRACT_TOOLS=off LOCI_MEMORY_EXTRACT_TIMEOUT_S=45",
  "A TypeScript lecture notes that API_KEY=undefined and apiKey: undefined are placeholder values, not secrets",
];

test("19 secret fixtures are each found and named by family", () => {
  assert.equal(BLOCKED.length, 19);
  for (const [kind, text] of BLOCKED) {
    const found = findSecret(text);
    assert.ok(found, `not found in: ${text}`);
    assert.equal(found.kind, kind, text);
  }
});

test("9 harmless fixtures pass", () => {
  assert.equal(ALLOWED.length, 9);
  for (const text of ALLOWED) assert.equal(findSecret(text), null, text);
});

test("redact replaces every match with its kind and keeps the other words", () => {
  const out = redact("password=hunter2secret and key sk-E2EFAKEKEY0123456789 for user@example.com");
  assert.equal(out, "[redacted:credential-assignment] and key [redacted:token] for user@example.com");
  assert.equal(redact(""), "");
  assert.equal(redact("nothing to redact in this sentence"), "nothing to redact in this sentence");
});

test("the save gate blocks a secret and names the kind", () => {
  const decision = saveGateDecision("Save this: api key sk-E2EFAKEKEY0123456789");
  assert.equal(decision.block, true);
  assert.match(decision.reason, /^loci-memory guard: token found; remove it and save the rest$/);
});

test("the save gate blocks a save over the size cap and asks for one fact", () => {
  const decision = saveGateDecision(`[decision] ${"x".repeat(SAVE_CAP_CHARS)}`);
  assert.equal(decision.block, true);
  assert.match(decision.reason, /^loci-memory guard: save is \d+ characters; save one fact per call/);
});

test("the save gate passes a normal save and a secret-free source_uri", () => {
  assert.deepEqual(
    saveGateDecision("[decision] The deploy retry count is 3.", "loci:///pi/loci/decision"),
    { block: false },
  );
  assert.equal(saveGateDecision("x".repeat(SAVE_CAP_CHARS)).block, false);
});

test("the save gate blocks a secret carried in source_uri", () => {
  const decision = saveGateDecision("[ops-fact] sandbox endpoint", "postgres://deploy:secretpw@db/loci");
  assert.equal(decision.block, true);
  assert.match(decision.reason, /url-credentials found/);
});

test("the save gate scans the save-time taxonomy fields (item 33, F5)", () => {
  // topic / category / subcategory are scanned like content and
  // source_uri: a secret in any of them blocks with its kind named.
  const topicHit = saveGateDecision("[decision] x", "loci:///pi/loci/decision", "api key sk-E2EFAKEKEY0123456789 for the sandbox");
  assert.equal(topicHit.block, true);
  assert.match(topicHit.reason, /token found/);
  const categoryHit = saveGateDecision("[decision] x", undefined, undefined, "password=hunter2secret");
  assert.equal(categoryHit.block, true);
  assert.match(categoryHit.reason, /credential-assignment found/);
  const subcategoryHit = saveGateDecision("[decision] x", undefined, undefined, undefined, "api key sk-E2EFAKEKEY0123456789");
  assert.equal(subcategoryHit.block, true);
  assert.match(subcategoryHit.reason, /token found/);
  // Clean taxonomy fields pass, and the size cap still counts the
  // content only — a long-but-clean topic never trips it.
  const clean = saveGateDecision("[decision] x", "loci:///pi/loci/decision", "loci-decision", "ops", "vectors");
  assert.deepEqual(clean, { block: false });
  const longTopic = saveGateDecision("[decision] x", undefined, "t".repeat(500));
  assert.deepEqual(longTopic, { block: false });
});

test("the save gate fails closed: text it cannot check is blocked", () => {
  assert.equal(saveGateDecision(undefined).block, true);
  assert.equal(saveGateDecision(42).block, true);
  assert.equal(saveGateDecision(null).block, true);
});

test("assignment-form credentials block, and redact hides the value", () => {
  const forms = [
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
    ["DATABASE_PASSWORD=hunter2secret", "hunter2secret"],
    ["SECRET_KEY=abc123defghi", "abc123defghi"],
    ["MY_API_KEY=abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwx"],
    ["MAIL_PASSWORD: hunter2secret", "hunter2secret"],
  ];
  for (const [text, value] of forms) {
    assert.equal(findSecret(text)?.kind, "credential-assignment", text);
    const decision = saveGateDecision(text);
    assert.equal(decision.block, true, text);
    assert.match(decision.reason, /credential-assignment found/);
    assert.ok(!decision.reason?.includes(value), `reason leaks the value: ${text}`);
    assert.equal(redact(text), "[redacted:credential-assignment]", text);
  }
});

test("placeholder assignment values are not secrets", () => {
  for (const text of ["API_KEY=undefined", "DATABASE_PASSWORD: null", "SECRET_KEY=false", "MY_API_KEY = none"]) {
    assert.equal(findSecret(text), null, text);
  }
});
