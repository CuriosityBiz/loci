---
name: loci-store
description: "Save a fact to loci long-term memory. Use when the user says save this, remember this, store this, note that, or don't forget, or asks to keep a decision, preference, machine fact, or project state for later sessions, or invokes /skill:loci-store with the text to save."
compatibility: "Requires the loci MCP server"
---

# loci-store — save one fact to loci

## Calling the tools (pi)

- `mcp__loci__loci_save` — the only write path. Call it as a direct tool
  when declared, otherwise from a codemode script:
  `tools.mcp__loci__loci_save({ content: "...", project: "loci",
  source_uri: "loci:///pi/loci/decision" })`.
- `mcp__loci__loci_recall` — the duplicate check before every save (below).
- Leave `db` and `provider` at their defaults. Failures come back as text
  starting `error:`.

## When to save

Save when the session produced something a later session would otherwise
have to rediscover:

- a decision with its reason ("we use X because Y", "we will not do Z");
- a user preference about how work is done ("terse replies", "run the gate
  before commit");
- a machine or operations fact verified in this session (a port, a path, a
  version, a service name, a command that worked and why another failed);
- project state at a stopping point (what is done, what is blocked, the
  next step);
- a correction the user made to the agent's behaviour or an earlier belief.

## What never to save

1. **Secrets and credentials**: API keys, tokens, passwords, private keys,
   `.env` values, connection strings with credentials, signed URLs — even
   when the user pastes them into the session.
2. **Code that lives in git**: file contents, diffs, implementations. Save
   the reason, the invariant, or the gotcha and name the file path.
3. **Transient output**: command output that can be rerun, stack traces
   with an obvious fix, todo lists, timers, progress counts.
4. **Conversation without a durable fact**: greetings, confirmations,
   restated instructions from this skill or the system prompt.
5. **Speculation presented as fact.** A hypothesis may be saved only with
   the type `hypothesis` in its text.
6. **Private data the user did not put on the record for memory**, and
   anything the user said not to remember.

Examples of bad and good saves: `references/save-examples.md`.

## How to write one save

- One fact per `loci_save` call. Target at most 1000 characters; hard cap
  4000 (the extension guard).
- Start with a type tag in square brackets: `[decision]`, `[preference]`,
  `[ops-fact]`, `[project-state]`, `[how-to]`, `[hypothesis]`. loci has no
  type parameter; the tag is plain text the lexical search finds.
- Write a self-contained statement: name the project and the subject; no
  pronouns that need the session ("we fixed it"); no relative time ("today",
  "just now"); no save timestamp or session id. Dates belong in the text
  only when they are part of the fact. Identical text replays without
  creating a duplicate, so volatile text defeats deduplication.
- An optional second line `Context:` with the evidence: the file path, the
  command, or the observation that established it.
- `project`: the lowercase repository or directory name of the session
  (`loci`, `mem-core`) or `user` for cross-project personal preferences.
- `source_uri`: `loci:///pi/<project>/<type>` (free text to the store).
- `topic`: name one at first save — a short kebab-case name derived from
  the project and the fact (e.g. `loci-decision`), with optional
  `category` and `subcategory` short words. Omit when unsure; the server
  falls back to the project name. The topic is set once and never
  changed: an identical re-save returns the same id and keeps the first
  topic and category. There is no rename path — loci cannot delete or
  supersede, so a wrong topic stays; correct the fact in the text
  instead. Never put the topic, category or sub-category into the memory
  text (identical text replays on a content hash; changed text forks a
  new memory) and never into `source_uri` (a fixed vocabulary map).
  Memories saved before the taxonomy existed keep their original topic.

## Near-duplicate check before every save

1. Recall the candidate text: `loci_recall` with the candidate as query,
   `k=3`, `project: ""`.
2. Read `cos=` on the first hit. If its excerpt is cut (marked with `…` at
   either end), `loci_fetch` the id before comparing lengths — the
   length-ratio rule and the number-or-date check read the full text, not
   the excerpt.
3. At 0.90 or above the fact is already known: skip the save and name the
   memory that already holds it — unless the new text begins
   `Corrects earlier note:` or differs from the recalled excerpt in a
   number, a date, or a negation. Then save it as a correction: start the
   text with `[decision] Corrects earlier note:` or `[ops-fact] Corrects
   earlier note:` and state the current truth.
   The length-ratio rule: a first hit at cosine 0.90 or above counts as a
   duplicate only when the candidate's length is between half and twice
   the hit's length; below half or above twice, require 0.95; at or below
   one quarter and at or beyond four times, never.
4. Below 0.90, save.

## After saving

Say so in one line with the first eight characters of the returned id.
When skipping, name the memory that already holds the fact and its date.