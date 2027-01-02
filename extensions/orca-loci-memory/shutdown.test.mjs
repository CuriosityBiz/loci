// Run with node --test shutdown.test.mjs. Exercise the real extension and disk queue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import install from "./index.ts";
import { LociClient } from "./loci-client.ts";

async function session(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "loci-quit-"));
  const env = process.env;
  process.env = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("LOCI_MEMORY_")));
  process.env.LOCI_MEMORY_DIR = dir;
  Object.assign(process.env, options.env);
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  const hooks = {}, entries = [], inputs = [], saves = [];
  const client = LociClient.prototype;
  t.mock.method(client, "start", async () => {});
  t.mock.method(client, "close", () => {});
  t.mock.method(client, "isReady", () => true);
  t.mock.method(client, "callTool", async (name, args) => {
    if (name !== "loci_save") return { text: "" };
    saves.push(args.content);
    return { text: "a".repeat(64) };
  });
  install({ on(k, h) { hooks[k] = h; }, registerCommand() {}, appendEntry() {} });
  const ctx = {
    mode: options.mode ?? "tui", cwd: dir, isIdle: () => true,
    sessionManager: { getBranch: () => entries, getLeafId: () => entries.at(-1)?.id },
    modelRegistry: {
      find: () => ({}), hasConfiguredAuth: () => true,
      async complete(_, prompt) {
        const text = prompt.messages[0].content[0].text;
        inputs.push(text);
        if (options.stall) return new Promise(() => {});
        const day = text.includes("Tuesday") ? "Tuesday" : "Monday";
        const item = { type: "decision", project: "atlas", evidence: options.evidence ?? "user message",
          text: "The Atlas project weekly release meeting is on " + day + "." };
        return { content: [{ type: "text", text: JSON.stringify(options.noFacts ? [] : [item]) }] };
      },
    },
  };
  await hooks.session_start({}, ctx);
  async function turn(text) {
    for (const [role, content] of [["user", text], ["assistant", "Understood."]])
      entries.push({ id: String(entries.length), type: "message", message: { role, content, timestamp: options.timestamp } });
    await hooks.agent_settled({}, ctx);
    await new Promise(resolve => setImmediate(resolve));
  }
  const quit = (reason = "quit") => hooks.session_shutdown({ reason }, ctx);
  return { turn, quit, inputs, saves };
}

const first = "The Atlas project weekly release meeting is on Monday.";
const correction = "Correction, the Atlas project weekly release meeting is on Tuesday.";
test("short session saves the corrected day exactly once at quit", async t => {
  const s = await session(t);
  await s.turn(first);
  await s.turn(correction);
  assert.equal(s.inputs.length, 0);
  await s.quit();
  await s.quit();
  assert.equal(s.saves.length, 1);
  assert.match(s.saves[0], /Tuesday/);
});
test("a correction inside the cooldown reaches save without replaying the old turn", async t => {
  const s = await session(t);
  await s.turn(first);
  for (let i = 0; i < 5; i++) await s.turn("Continue.");
  assert.match(s.saves[0], /Monday/);
  await s.turn(correction);
  assert.equal(s.inputs.length, 1);
  await s.quit();
  assert.equal(s.saves.length, 2);
  assert.match(s.saves[1], /Tuesday/);
  assert.doesNotMatch(s.inputs[1], /Monday/);
});
test("fully processed session does not extract twice", async t => {
  const s = await session(t);
  for (let i = 0; i < 6; i++) await s.turn(first);
  await s.quit();
  assert.equal(s.inputs.length, 1);
});
for (const [label, options] of Object.entries({
  empty: {}, disabled: { env: { LOCI_MEMORY_HOOKS: "off" } },
  brief: { env: { LOCI_MEMORY_HOOKS: "brief" } },
  none: { env: { LOCI_MEMORY_EXTRACTOR: "none" } },
  headless: { mode: "print", env: { LOCI_MEMORY_HOOKS: "all" } },
  reload: { reason: "reload" },
})) test(label + " skips final extraction", async t => {
  const s = await session(t, options);
  if (label !== "empty") await s.turn(first);
  await s.quit(options.reason);
  assert.equal(s.inputs.length, 0);
});
test("one user statement and one reply can produce a durable memory", async t => {
  const s = await session(t);
  await s.turn(first);
  await s.quit();
  assert.equal(s.saves.length, 1);
  assert.match(s.saves[0], /Monday/);
});
test("one exchange with no durable facts is considered but never saved", async t => {
  const s = await session(t, { noFacts: true });
  await s.turn("Hello");
  await s.quit();
  assert.equal(s.inputs.length, 1);
  assert.deepEqual(s.saves, []);
});
test("an unresponsive extractor cannot block exit indefinitely", { timeout: 3500 }, async t => {
  const s = await session(t, { stall: true, env: { LOCI_MEMORY_SHUTDOWN_FLUSH_S: "1" } });
  await s.turn(first);
  await s.quit();
  assert.equal(s.inputs.length, 1);
  assert.deepEqual(s.saves, []);
});

test("quit sends the source-anchored schedule to loci_save", async t => {
  const s = await session(t, {
    timestamp: Date.parse("2027-01-02T00:43:00Z"), evidence: "schedule:1",
    env: { LOCI_MEMORY_TIMEZONE: "America/Los_Angeles" },
  });
  const source = "Move next Monday's meeting to Tuesday.";
  await s.turn(source);
  await s.quit();
  assert.match(s.inputs[0], /schedule:1 event_date=2027-01-05 previous_date=2027-01-04/);
  assert.deepEqual(s.saves, [
    "[decision] event_date=2027-01-05 previous_date=2027-01-04 tz=America/Los_Angeles | source: " + source,
  ]);
});
