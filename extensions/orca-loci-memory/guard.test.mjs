// guard.test.mjs — the secret gate of orca-loci-memory under the Node test runner.
//
// Plan 2026-12-22 §4.6, §7 LS.4: 20 fixtures, 12 that must block and 8 that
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
];

test("12 secret fixtures are each found and named by family", () => {
  assert.equal(BLOCKED.length, 12);
  for (const [kind, text] of BLOCKED) {
    const found = findSecret(text);
    assert.ok(found, `not found in: ${text}`);
    assert.equal(found.kind, kind, text);
  }
});

test("8 harmless fixtures pass", () => {
  assert.equal(ALLOWED.length, 8);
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

test("the save gate fails closed: text it cannot check is blocked", () => {
  assert.equal(saveGateDecision(undefined).block, true);
  assert.equal(saveGateDecision(42).block, true);
  assert.equal(saveGateDecision(null).block, true);
});
