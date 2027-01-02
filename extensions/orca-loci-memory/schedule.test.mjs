import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schedule } from "./schedule.ts";
import { buildTranscriptSlice, validateAndEnqueue, flushQueue, nearDupDecision } from "./extract.ts";

const zone = "America/Los_Angeles";
const at = "2027-01-02T00:43:00Z"; // Friday, Jan 1 locally
const move = "Move next Monday’s meeting to Tuesday.";
const timing = "event_date=2027-01-05 previous_date=2027-01-04 tz=" + zone;
const weekly = "The Atlas project weekly release meeting is on Tuesday.";

test("one-time move anchors both dates to the source turn", () => {
  assert.equal(schedule(move, at, zone), timing);
  assert.equal(schedule(move.replace("’", "'"), Date.parse(at), zone), timing);
});
test("local midnight and DST use civil days rather than elapsed hours", () => {
  const text = "Atlas meeting is next Saturday.";
  assert.match(schedule(text, at, zone), /2027-01-02/);
  assert.match(schedule(text, at, "UTC"), /2027-01-09/);
  assert.match(schedule(move, "2027-03-14T07:30:00Z", zone), /2027-03-16 previous_date=2027-03-15/);
  assert.match(schedule(move, "2026-12-31T18:00:00Z", zone), /2027-01-05/);
});
test("missing anchors, ambiguous dates and non-statements are left alone", () => {
  for (const time of [undefined, "invalid", "2027-01-01T12:00:00"]) assert.equal(schedule(move, time, zone), undefined);
  assert.equal(schedule(move, at, "Bad/Zone"), undefined);
  for (const text of ["Meeting is Monday.", "Is the meeting next Monday?", "Move next Friday's meeting to Monday.", "Move next Monday's weekly meeting to Tuesday."])
    assert.equal(schedule(text, at, zone), undefined);
});
test("a weekly rule remains recurring and weekday changes survive near-duplicate detection", () => {
  const tu = schedule(weekly, at, zone);
  assert.equal(tu, "RRULE:FREQ=WEEKLY;BYDAY=TU");
  assert.equal(schedule("Atlas meeting every Tuesday.", undefined, zone), tu);
  const hit = { cos: "0.95", excerpt: schedule(weekly.replace("Tuesday", "Monday"), at, zone) };
  assert.equal(nearDupDecision(tu, [hit], .9).action, "correction");
  assert.equal(nearDupDecision(tu, [{ ...hit, excerpt: tu }], .9).action, "drop");
});
test("a source citation saves verified dates and the original statement through the queue", async t => {
  const old = process.env.LOCI_MEMORY_TIMEZONE;
  process.env.LOCI_MEMORY_TIMEZONE = zone;
  const stateDir = mkdtempSync(join(tmpdir(), "loci-time-"));
  t.after(() => {
    if (old === undefined) delete process.env.LOCI_MEMORY_TIMEZONE;
    else process.env.LOCI_MEMORY_TIMEZONE = old;
    rmSync(stateDir, {recursive: true, force: true});
  });
  const schedules = new Map();
  const transcript = buildTranscriptSlice(["user","assistant"].map(role => ({
    type: "message", timestamp: at, message: {role, content: move},
  })), {includeTools: false, maxChars: 24000, schedules});
  assert.ok(transcript.includes("[schedule:1 " + timing + "]"));
  assert.equal(schedules.size, 1);
  const item = {type:"decision", text:"Model paraphrase of the rescheduled meeting.", evidence:"schedule:1"};
  const result = await validateAndEnqueue([item, {...item, evidence:"schedule:99"}], {
    schedules, stateDir, client:null, sessionId:"demo", project:"atlas",
    extractor:"fixture", threshold:.9, maxItems:8, log:()=>{},
  });
  assert.equal(result.dropped, 1);
  const calls = [];
  await flushQueue({isReady:()=>true, callTool:async (name,args)=>{
    calls.push([name,args.content]);
    return {text:"a".repeat(64)};
  }},stateDir);
  assert.deepEqual(calls,[["loci_save","[decision] " + timing + " | source: " + move]]);
});
