# loci

MCP server (fastmcp, stdio) for [mem-core](../mem-core) — the local-first AI memory
system. Thin transport wrapper only: every tool body is argument handling plus a
call into the `mem_core` functional API (`mem_core.wiring`, `LocalSearch`,
`Storer`, `RelationalStore`). No business logic lives here.

Named for the *method of loci* — a mnemonic walk through familiar places to find
what you stored.

## Tools

| Tool | Purpose |
|---|---|
| `loci_status` | Counts for memories, topics, strands; the database path. |
| `loci_recall` | Search. One header line per hit: `id score=<rrf> cos=<vector cosine> topic= project= created_at=`, then a two-space-indented excerpt of up to 240 characters. There is no relevance floor: low scores and unrelated hits are normal. |
| `loci_save` | Save one message of text. Memory ids are `sha256(content)`, so an exact re-save replays without creating a duplicate. |
| `loci_fetch` | Full text of one memory; `history: true` adds `created_at` and event bounds. |

Errors are plain strings beginning `error:` (for example
`error: unknown memory id: deadbeef`), returned with `isError: false`.

The database defaults to `mem-core.db` in the server's working directory;
the live installation runs it from `~/.local/share/loci`.

## Skills

`skills/loci`, `skills/loci-store` and `skills/loci-recall` teach an agent to
use the four tools: background and rules of use (`loci`), explicit
"save this" requests (`loci-store`, including the near-duplicate check before
every save), and explicit look-ups (`loci-recall`, including how to read
`cos=`, `topic` and `created_at`). They follow the Agent Skills specification
and install for any compatible agent, for example:

```bash
DISABLE_TELEMETRY=1 npx skills add CuriosityBiz/loci --skill loci --skill loci-store --skill loci-recall -g -a pi -y
```

The skill bodies are agent-neutral; the MCP tool names and call forms pi
needs live in each skill's "Calling the tools (pi)" section.

## Extension: `extensions/orca-loci-memory`

A pi extension that gives every pi session a loci memory loop without the
model being asked to manage memory:

- **Briefing.** On the first prompt of a session the extension recalls the
  session's nearest memories and injects them once as a hidden
  `custom_message` (`loci-memory-brief`), framed as data, at most four items
  and 1200 characters inside a 2500 ms bound.
- **Extraction.** When the agent settles idle, after enough new text and a
  minimum interval, the extension calls the configured extractor model
  (default the local `Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom`) over the
  session transcript to pull durable learnings, gates each candidate through
  a secret filter and a cosine near-duplicate check (threshold 0.90; a text
  that starts with `Corrects earlier note:` or differs in a number, date or
  negation saves as a correction), queues it on disk and saves it through a
  private stdio connection to loci. pi's own compaction summaries are
  harvested the same way without a model call.
- **Secret gate.** Every `mcp__loci__loci_save` call in a session with hooks
  enabled (the default for tui and rpc runs; headless and `off` sessions have
  no hook) passes a `tool_call`
  gate: content matching a secret pattern (key blocks, token prefixes,
  credential assignments, JWT and high-entropy shapes) is blocked, and
  saves over 4000 characters are refused. The gate fails closed. The gate
  also runs on extractor candidates before they reach the queue.
- **Queue and shutdown.** Learnings land in `pending.jsonl` first and are
  flushed to loci from there; a crash or SIGKILL does not lose what the
  queue already holds — the next session start drains it (queue rewrites
  are temp-file + rename and merge into a fresh re-read, so a killed flush
  or a concurrent extraction cannot drop lines). A run killed before it
  queued anything leaves its candidates to a later session's extraction.
  On interactive terminal quit, after waiting for any active extraction, the
  extension checks remaining messages once even below the idle threshold or
  during cooldown. This may call the configured extractor for a single exchange.
  The additional wait uses LOCI_MEMORY_SHUTDOWN_FLUSH_S (default 5 seconds).
  A timeout or forced exit can leave facts uncaptured. The usual queue flush
  follows when no extraction remains active. Other modes skip this final pass.

State lives under `LOCI_MEMORY_DIR` (default `~/.local/share/loci/pi-hooks`):
`pending.jsonl`, `saved.jsonl`, `failed.jsonl`, `extract.lock`, `hook.log`
and `config.json`. `hook.log` records the timing of every stage. Nothing in
the extension has a UI beyond a status line, the hidden briefing and the
slash command below.

Headless worker sessions (`--mode json -p --no-session`, the shape pi's
subagents run in) and `json`/`print` runs skip everything by default.

### Toggles

Environment variables override `config.json` in `LOCI_MEMORY_DIR`, which
overrides the built-in default. The main ones:

| Key | Default | Meaning |
|---|---|---|
| `LOCI_MEMORY_HOOKS` | `all` (tui/rpc), `off` (json/print) | `all`, `brief`, `extract`, `off` |
| `LOCI_MEMORY_EXTRACTOR` | `Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom` | `provider/model` of the nested extractor; `none` keeps only the compaction harvest |
| `LOCI_MEMORY_NEAR_DUP_COS` | `0.90` | Cosine at or above which a candidate counts as already known |
| `LOCI_MEMORY_CLOUD_BRIEF` | `1` | `0` skips the briefing when the session model is not in `LOCI_MEMORY_LOCAL_PROVIDERS` |
| `LOCI_MEMORY_PROJECT_DENY` | empty | Comma-separated project names with no briefing and no saves |
| `LOCI_MEMORY_DIR`, `LOCI_MEMORY_DB`, `LOCI_MEMORY_MCP_JSON` | see above | State directory, database, and the mcp.json read for the private loci connection |

A session command handles the rest: `/loci-memory status|brief|extract|flush|off|brief-only|extract-only|all`.

### Activation

```bash
DISABLE_TELEMETRY=1 npx skills add CuriosityBiz/loci --skill loci --skill loci-store --skill loci-recall -g -a pi -y
```

then add the extension to `~/.pi/agent/settings.json`:

```json
"extensions": ["/home/trooteye/workspace/loci/extensions/orca-loci-memory"]
```

and, optionally, `"toolExposure": { "loci_recall": "direct", "loci_save": "direct", "loci_fetch": "direct" }`
on the `loci` entry of `~/.pi/agent/mcp.json` so the model can call the tools
directly instead of through codemode. `/reload` re-reads skills and
extensions in open sessions.

## Tests

```bash
uv run pytest -q                 # the MCP server suite (offline)
node --test extensions/orca-loci-memory/guard.test.mjs     # secret gate fixtures
node --test extensions/orca-loci-memory/shutdown.test.mjs  # interactive quit with fake model and MCP
node --test extensions/orca-loci-memory/extract.test.mjs   # extraction parse/validate
LOCI_E2E=1 uv run pytest -q tests/pi_hooks/               # end-to-end through real pi sessions
```

The end-to-end suite starts one-shot pi sessions against a temporary database
and state directory and skips unless `LOCI_E2E=1`; it needs the local
Lemonade model and the loci embedding model running.

The design for all of the above is `docs/plan/2026-12-22-loci-skills-hooks.md`.
