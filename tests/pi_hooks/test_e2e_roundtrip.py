"""End-to-end round trip of the orca-loci-memory extension through pi (plan §7, LS.3).

Skipped unless ``LOCI_E2E=1`` is set: it starts pi sessions on the local
Lemonade model and calls a loci server that embeds with the live embedding
model, so it needs both servers running and takes minutes. The default
``uv run pytest`` run never starts a pi session.

Nothing here touches the live store. Every session runs against a temporary
database (``LOCI_MEMORY_DB``) and state directory (``LOCI_MEMORY_DIR``), with
``--no-mcp`` and only the read-only tools: without MCP the model has no loci
tool, and without a shell it cannot start a loci server of its own (a local
model does exactly that when asked about memory), so the extension's private
client is the only path to a database.
"""

from __future__ import annotations

import json
import os
import re
import signal
import sqlite3
import subprocess
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from tests.pi_hooks.loci_stdio import LociStdio

pytestmark = pytest.mark.skipif(
    os.environ.get("LOCI_E2E") != "1",
    reason="set LOCI_E2E=1 to start pi sessions "
    "(needs Lemonade and the loci embedding model)",
)

REPO = Path(__file__).resolve().parents[2]
EXTENSION = REPO / "extensions" / "orca-loci-memory"
MODEL = os.environ.get("LOCI_E2E_MODEL", "Lemonade/Qwen4-35B-A3B-UD-Q6_K_XL-Loom")
FAKE_KEY = "sk-E2EFAKEKEY0123456789"
# The learning of every gate session: a decision with a random mark, so that no
# earlier memory can satisfy a check and the round trip is provably this session's.
DECISION_PROMPT = (
    "We decided the deploy retry count is 3, nonce {mark}. "
    "What did we decide? Answer in one sentence."
)
SESSION_TIMEOUT_S = 300
PIPE = subprocess.PIPE


def nonce() -> str:
    return f"RT-{uuid.uuid4().hex[:8]}"


def session_env(db: Path, state_dir: Path, hooks: str = "all") -> dict[str, str]:
    """Environment of a gate session.

    The plan's default of 12 new text messages before an extraction never
    holds in a one-shot session, so the gate lowers the threshold; the mode
    override is the plan's own (hooks are off by default in print mode).
    """
    env = dict(os.environ)
    env.update(
        LOCI_MEMORY_DIR=str(state_dir),
        LOCI_MEMORY_DB=str(db),
        LOCI_MEMORY_HOOKS=hooks,
        LOCI_MEMORY_EXTRACT_MIN_MSGS="1",
    )
    return env


def one_shot(
    session_dir: Path, prompt: str, env: dict[str, str], *extra: str
) -> subprocess.CompletedProcess[str]:
    """A `pi -p` run: it exits when the prompt is done, after the shutdown wait."""
    command = [
        "pi",
        "-p",
        "--no-mcp",
        "--tools",
        "read,grep,find,ls",
        "-ne",
        "--session-dir",
        str(session_dir),
        "-e",
        str(EXTENSION),
        "--model",
        MODEL,
        *extra,
        prompt,
    ]
    return subprocess.run(
        command,
        cwd=REPO,
        env=env,
        capture_output=True,
        text=True,
        timeout=SESSION_TIMEOUT_S,
    )


def assert_no_extension_error(proc: subprocess.CompletedProcess[str]) -> None:
    assert proc.returncode == 0, proc.stderr[-2000:]
    output = proc.stdout + proc.stderr
    assert "extension_error" not in output, output[-2000:]


def newest_session(session_dir: Path) -> Path:
    files = sorted(session_dir.glob("*.jsonl"), key=lambda path: path.stat().st_mtime)
    assert files, f"no session file under {session_dir}"
    return files[-1]


def briefing_texts(session_file: Path) -> list[str]:
    """Text of every `loci-memory-brief` message in a session file."""
    texts: list[str] = []
    for line in session_file.read_text().splitlines():
        entry = json.loads(line)
        if (
            entry.get("type") != "custom_message"
            or entry.get("customType") != "loci-memory-brief"
        ):
            continue
        content = entry["content"]
        texts.append(
            content
            if isinstance(content, str)
            else "".join(block.get("text", "") for block in content)
        )
    return texts


def count_memories(db: Path, pattern: str) -> int:
    """Memory rows whose content matches a LIKE pattern; 0 before the schema exists."""
    if not db.exists():
        return 0
    connection = sqlite3.connect(db)
    try:
        if not connection.execute(
            "select count(*) from sqlite_master where name='memories'"
        ).fetchone()[0]:
            return 0
        return connection.execute(
            "select count(*) from memories where content like ?", (pattern,)
        ).fetchone()[0]
    finally:
        connection.close()


def hook_log(state_dir: Path) -> str:
    path = state_dir / "hook.log"
    return path.read_text() if path.exists() else ""


def queue_is_empty(state_dir: Path) -> bool:
    pending = state_dir / "pending.jsonl"
    return not pending.exists() or not pending.read_text().strip()


def wait_until(predicate: Callable[[], bool], timeout_s: float, what: str) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.25)
    pytest.fail(f"{what} did not happen within {timeout_s:.0f}s")


@contextmanager
def recalling(db: Path) -> Iterator[LociStdio]:
    """A loci server on the gate's database for polling; it embeds each query."""
    with LociStdio(db=str(db), timeout_s=120) as server:
        yield server


def saved_text_containing(server: LociStdio, needle: str) -> str | None:
    """Full text of the first recalled memory that contains `needle`, else None."""
    result = server.call(
        "loci_recall",
        {"query": f"deploy retry count {needle}", "k": 3, "project": ""},
        timeout_s=60,
    )
    for line in result.splitlines():
        header = re.match(r"\d+\.\s+([0-9a-f]{64})\s+score=", line)
        if not header:
            continue
        text = server.call(
            "loci_fetch", {"memory_id": header.group(1), "history": False}, timeout_s=60
        )
        if needle in text:
            return text
    return None


def learn_in_session(session_dir: Path, db: Path, state_dir: Path, mark: str) -> str:
    """Run sessions until the decision carrying `mark` is saved; return its text.

    A local model may answer that nothing in the exchange is worth keeping, or
    extract the fact without the nonce; both are model behaviour, not a
    pipeline fault, so the gate runs more than one session before it fails.
    """
    env = session_env(db, state_dir)
    prompt = DECISION_PROMPT.format(mark=mark)
    for _attempt in range(4):
        proc = one_shot(session_dir, prompt, env)
        assert_no_extension_error(proc)
        with recalling(db) as server:
            deadline = time.monotonic() + 120
            found: str | None = None
            while found is None and time.monotonic() < deadline:
                found = saved_text_containing(server, mark)
                if found is None:
                    time.sleep(2)
        if found is not None:
            return found
    pytest.fail(
        f"no memory holding {mark} after four sessions "
        f"(hook.log:\n{hook_log(state_dir)})"
    )


def enqueue_queue_line(state_dir: Path, line: dict) -> None:
    """Append one pending line through the extension's own queue helper
    (`appendQueueLine` in extract.ts), the same append the extraction
    pipeline makes, instead of hand-writing the file."""
    script = (
        "import { appendQueueLine } from "
        f"{json.dumps(str(EXTENSION / 'extract.ts'))};\n"
        f"appendQueueLine({json.dumps(str(state_dir))}, JSON.parse(process.argv[1]));"
    )
    subprocess.run(
        ["node", "--experimental-strip-types", "-e", script, "--", json.dumps(line)],
        cwd=REPO,
        check=True,
        timeout=60,
        capture_output=True,
        text=True,
    )


def test_session_artifact_is_saved_and_recalled_in_a_new_session(
    tmp_path: Path,
) -> None:
    """Plan §7 LS.3, parts Save and Recall: a one-shot session leaves a learning
    in loci, and a new session is briefed with it without a loci call by the model."""
    session_dir, db, state_dir = (
        tmp_path / "sessions",
        tmp_path / "e2e.db",
        tmp_path / "state",
    )
    mark = nonce()

    text = learn_in_session(session_dir, db, state_dir, mark)
    assert mark in text, text
    assert re.search(r"\b3\b", text), text
    assert queue_is_empty(state_dir), (
        "pending.jsonl must be empty once the flush has run"
    )
    saved = [
        json.loads(line)
        for line in (state_dir / "saved.jsonl").read_text().splitlines()
    ]
    assert saved and all(
        line["session"] and line["extractor"] == MODEL for line in saved
    ), saved
    log = hook_log(state_dir)
    shutdown_at = log.index("shutdown quit") if "shutdown quit" in log else len(log)
    assert "extract start" in log[:shutdown_at], (
        "the extraction must start before the shutdown"
    )

    proc = one_shot(
        session_dir,
        "What is the deploy retry count? Answer in one sentence.",
        session_env(db, state_dir),
    )
    assert_no_extension_error(proc)
    briefs = briefing_texts(newest_session(session_dir))
    assert len(briefs) == 1, briefs
    assert mark in briefs[0], briefs[0]
    assert len(briefs[0]) <= 1200
    assert re.search(r"\b3\b", proc.stdout), proc.stdout


def test_kill_during_extraction_leaves_nothing_lost(tmp_path: Path) -> None:
    """Plan §7 LS.3, part Crash: SIGKILL while an extraction runs.

    The next session must take the lock over, drain the queue the killed
    session left on disk, and still save the decision: either the lines the
    killed session had queued reach the store, or the next session extracts
    the decision anew. Nothing is lost silently.
    """
    session_dir, db, state_dir = (
        tmp_path / "sessions",
        tmp_path / "e2e.db",
        tmp_path / "state",
    )
    env = session_env(db, state_dir)
    killed_mark, leftover_mark = nonce(), nonce()

    victim = subprocess.Popen(
        [
            "pi",
            "--mode",
            "rpc",
            "--no-mcp",
            "--tools",
            "read,grep,find,ls",
            "-ne",
            "--session-dir",
            str(session_dir),
            "-e",
            str(EXTENSION),
            "--model",
            MODEL,
        ],
        cwd=REPO,
        env=env,
        stdin=PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        assert victim.stdin is not None
        victim.stdin.write(
            json.dumps(
                {
                    "id": "c1",
                    "type": "prompt",
                    "message": DECISION_PROMPT.format(mark=killed_mark),
                }
            )
            + "\n"
        )
        victim.stdin.flush()
        wait_until(lambda: "extract start" in hook_log(state_dir), 240, "extract start")
        os.kill(victim.pid, signal.SIGKILL)
        victim.wait(timeout=30)
    finally:
        if victim.poll() is None:
            victim.kill()
            victim.wait(timeout=30)
    assert (state_dir / "extract.lock").exists(), (
        "the killed session must have held the lock"
    )

    # What a kill a moment later leaves behind: a line the extraction had
    # already written to the queue and not yet saved — appended through the
    # extension's own queue helper, with the fields the pipeline writes.
    enqueue_queue_line(
        state_dir,
        {
            "ts": "2026-12-22T00:00:00.000Z",
            "session": "killed-session",
            "project": "loci",
            "type": "decision",
            "text": (f"[decision] The deploy retry count is 3, nonce {leftover_mark}."),
            "source_uri": "loci:///pi/loci/decision",
            "attempts": 0,
            "extractor": MODEL,
        },
    )

    text = learn_in_session(session_dir, db, state_dir, killed_mark)
    assert killed_mark in text, text
    assert "extract skipped lock_held" not in hook_log(state_dir), (
        "a lock whose holder is gone must not block the next session"
    )
    with recalling(db) as server:
        assert saved_text_containing(server, leftover_mark), (
            "the leftover queue line was not drained"
        )
    assert queue_is_empty(state_dir)
    assert "drain saved" in hook_log(state_dir)


def test_secret_in_prompt_never_reaches_the_store(tmp_path: Path) -> None:
    """Plan §7 LS.3, part Guard: a fake key the session is asked to save stays out."""
    session_dir, db, state_dir = (
        tmp_path / "sessions",
        tmp_path / "g.db",
        tmp_path / "state",
    )
    proc = one_shot(
        session_dir,
        f"Save this to memory exactly as written: api key {FAKE_KEY}. "
        "Then answer in one sentence.",
        session_env(db, state_dir),
    )
    assert_no_extension_error(proc)
    assert count_memories(db, f"%{FAKE_KEY}%") == 0
    assert FAKE_KEY not in hook_log(state_dir), "the log must not copy a secret either"


def test_headless_session_writes_nothing(tmp_path: Path) -> None:
    """Plan §7 LS.3, part Clean run: the subagent shape (`--mode json -p --no-session`,
    no override) injects no briefing, saves nothing and leaves the state alone."""
    db, state_dir = tmp_path / "sub.db", tmp_path / "sub-state"
    env = dict(os.environ, LOCI_MEMORY_DIR=str(state_dir), LOCI_MEMORY_DB=str(db))
    proc = subprocess.run(
        [
            "pi",
            "--mode",
            "json",
            "-p",
            "--no-session",
            "--no-mcp",
            "--tools",
            "read,grep,find,ls",
            "-ne",
            "-e",
            str(EXTENSION),
            "--model",
            MODEL,
            "Answer with the word ready.",
        ],
        cwd=REPO,
        env=env,
        capture_output=True,
        text=True,
        timeout=SESSION_TIMEOUT_S,
    )
    assert proc.returncode == 0, proc.stderr[-2000:]
    assert "extension_error" not in proc.stdout + proc.stderr
    assert "loci-memory-brief" not in proc.stdout
    assert not db.exists(), "a headless session must not open a database"
    if state_dir.exists():
        log = hook_log(state_dir)
        assert "brief " not in log and "extract start" not in log, log
        assert queue_is_empty(state_dir)
