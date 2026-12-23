"""Tests for the mem-core MCP server.

In-process fastmcp Client over FastMCPTransport — exercises the four
tools: loci_status, loci_recall, loci_save, loci_fetch.

Verifies:
* Exactly 4 tools registered.
* loci_status on a tmp db returns counts.
* loci_save → loci_recall round-trip (fake provider).
* loci_fetch round-trip (save → fetch returns verbatim content).
* Graceful error responses (nonexistent db → "error: ..." string).
* No real model download (fake provider always in tests).
* LC.1 recall output shape (plan 2026-12-22 §5.4): header fields
  score/cos/topic/project/created_at, cosine for vector-leg hits,
  "cos=-" for lexical-only hits, and the ≤240-char excerpt line.
"""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from fastmcp import Client
from fastmcp.client.transports import FastMCPTransport
from mem_core.config import get_settings
from mem_core.storage.relational_store import RelationalStore
from mem_core.types import Memory

from loci.server import (
    _cosine_from_vector_score,
    _make_excerpt,
    _query_tokens,
    build_provider,
    build_store,
    mcp,
)

# ---------------------------------------------------------------------------
# Fixture: tmp_path for database files
# ---------------------------------------------------------------------------


@pytest.fixture()
def tmp_db(tmp_path: Path) -> Path:
    """Return a path for a temporary database file."""
    return tmp_path / "mem-core.db"


# ---------------------------------------------------------------------------
# Tool listing
# ---------------------------------------------------------------------------


def test_list_tools_exactly_four(tmp_db: Path) -> None:
    """Exactly four tools are registered: status, recall, save, fetch."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            tools = await client.list_tools()
            tool_names = {t.name for t in tools}
            assert tool_names == {
                "loci_status",
                "loci_recall",
                "loci_save",
                "loci_fetch",
            }

    asyncio.run(_check())


def test_fetch_round_trip(tmp_db: Path) -> None:
    """loci_save then loci_fetch: returns verbatim content."""

    async def _check() -> None:
        save_content = "How do I authenticate with the API?"
        async with Client(FastMCPTransport(mcp)) as client:
            # Save
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": save_content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = [
                line.strip()
                for line in save_result.content[0].text.strip().split("\n")
                if line.strip()
            ]
            assert len(saved_ids) >= 1
            saved_id = saved_ids[0]

            # Fetch
            fetch_result = await client.call_tool(
                "loci_fetch",
                {"memory_id": saved_id, "db": str(tmp_db)},
            )
            assert fetch_result.is_error is False
            text = fetch_result.content[0].text
            assert text == save_content

    asyncio.run(_check())


def test_fetch_via_recall_chain(tmp_db: Path) -> None:
    """loci_save → loci_recall → parse id → loci_fetch: verbatim content."""

    async def _check() -> None:
        original = "You need to use an API key in the Authorization header."
        async with Client(FastMCPTransport(mcp)) as client:
            # Save
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": original,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content

            # Recall
            recall_result = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert recall_result.is_error is False
            recall_text = recall_result.content[0].text

            # Parse memory id from recall output: "1. {memory_id} score=..."
            first_line = recall_text.strip().split("\n")[0]
            prefix, _ = first_line.split(" score=")
            mem_id = prefix.split(". ", 1)[1]

            # Fetch
            fetch_result = await client.call_tool(
                "loci_fetch",
                {"memory_id": mem_id, "db": str(tmp_db)},
            )
            assert fetch_result.is_error is False
            text = fetch_result.content[0].text
            assert text == original

    asyncio.run(_check())


def test_fetch_unknown_id(tmp_db: Path) -> None:
    """loci_fetch with unknown memory_id returns an error string."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_fetch",
                {"memory_id": "nonexistent-id-12345", "db": str(tmp_db)},
            )
            assert result.is_error is False
            text = result.content[0].text
            assert text.startswith("error: unknown memory id: nonexistent-id-12345")

    asyncio.run(_check())


def test_fetch_truncation(tmp_db: Path) -> None:
    """loci_fetch truncates content when fetch_max_chars is set."""
    # Build long content exceeding 2048 chars.
    long_content = "A" * 3000

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            # Save long content
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": long_content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = [
                line.strip()
                for line in save_result.content[0].text.strip().split("\n")
                if line.strip()
            ]
            assert len(saved_ids) >= 1
            saved_id = saved_ids[0]

            # Fetch with fetch_max_chars=2048 (from settings.yaml default)
            fetch_result = await client.call_tool(
                "loci_fetch",
                {"memory_id": saved_id, "db": str(tmp_db)},
            )
            assert fetch_result.is_error is False
            text = fetch_result.content[0].text
            # Truncated: starts with first 2048 chars, ends with marker
            truncation_marker = "\n[content truncated, use fetch_max_chars to adjust]"
            assert text.startswith(long_content[:2048])
            assert text.endswith(truncation_marker)
            assert len(text) == 2048 + len(truncation_marker)

    asyncio.run(_check())


def test_fetch_no_truncation_when_none(
    tmp_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """loci_fetch returns full content when fetch_max_chars is None."""
    long_content = "B" * 3000

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            # Save
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": long_content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = [
                line.strip()
                for line in save_result.content[0].text.strip().split("\n")
                if line.strip()
            ]
            assert len(saved_ids) >= 1
            saved_id = saved_ids[0]

            # Fetch with fetch_max_chars=None → full content
            fetch_result = await client.call_tool(
                "loci_fetch",
                {"memory_id": saved_id, "db": str(tmp_db)},
            )
            assert fetch_result.is_error is False
            text = fetch_result.content[0].text
            assert text == long_content
            assert "truncated" not in text

    # Patch get_settings to return a config with fetch_max_chars=None.
    from mem_core.config import RetrievalConfig, Settings

    fake_settings = Settings(
        presets=get_settings().presets,
        active_preset=get_settings().active_preset,
        batch_size=get_settings().batch_size,
        cache_dir=get_settings().cache_dir,
        fusion=get_settings().fusion,
        retrieval=RetrievalConfig(k=3, fetch_max_chars=None),
        window_policy=get_settings().window_policy,
        chunk_cap=get_settings().chunk_cap,
        source_topics=get_settings().source_topics,
        default_topic=get_settings().default_topic,
    )

    monkeypatch.setattr("loci.server.get_settings", lambda: fake_settings)
    asyncio.run(_check())


def test_fetch_db_param(tmp_db: Path) -> None:
    """loci_fetch against a custom db path works."""
    save_content = "Custom db test content"

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            # Save to custom db
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": save_content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = [
                line.strip()
                for line in save_result.content[0].text.strip().split("\n")
                if line.strip()
            ]
            assert len(saved_ids) >= 1
            saved_id = saved_ids[0]

            # Fetch from the same custom db
            fetch_result = await client.call_tool(
                "loci_fetch",
                {"memory_id": saved_id, "db": str(tmp_db)},
            )
            assert fetch_result.is_error is False
            text = fetch_result.content[0].text
            assert text == save_content

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# loci_status
# ---------------------------------------------------------------------------


def test_status_new_db(tmp_db: Path) -> None:
    """loci_status on a fresh db reports zero counts."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool("loci_status", {"db": str(tmp_db)})
            assert result.is_error is False
            # Parse the text content
            text = result.content[0].text
            assert "memories: 0" in text
            assert "topics: 0" in text
            assert "strands: 0" in text
            assert str(tmp_db) in text
            assert "RelationalStore" in text

    asyncio.run(_check())


def test_status_after_ingest(tmp_db: Path) -> None:
    """loci_status after loci_save shows the saved memory."""

    async def _check() -> None:
        save_input = "How do I authenticate with the API?"
        async with Client(FastMCPTransport(mcp)) as client:
            # Save content
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": save_input,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = save_result.content[0].text.strip().split("\n")
            assert len(saved_ids) >= 1

            # Status should show at least 1 memory
            status_result = await client.call_tool("loci_status", {"db": str(tmp_db)})
            assert status_result.is_error is False
            status_text = status_result.content[0].text
            mem_line = next(
                line
                for line in status_text.splitlines()
                if line.startswith("memories:")
            )
            mem_count = int(mem_line.split(":")[1].strip())
            assert mem_count >= 1

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# loci_recall
# ---------------------------------------------------------------------------


def test_recall_no_query(tmp_db: Path) -> None:
    """loci_recall with empty query returns 'No query provided'."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_recall",
                {"query": "", "db": str(tmp_db), "provider": "fake"},
            )
            assert result.is_error is False
            text = result.content[0].text
            assert "No query provided" in text

    asyncio.run(_check())


def test_recall_no_hits(tmp_db: Path) -> None:
    """loci_recall on empty db returns 'No hits'."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_recall",
                {"query": "hello", "db": str(tmp_db), "provider": "fake"},
            )
            assert result.is_error is False
            text = result.content[0].text
            assert "No hits" in text

    asyncio.run(_check())


def test_recall_round_trip(tmp_db: Path) -> None:
    """loci_save then loci_recall: the saved content appears in results."""

    async def _check() -> None:
        save_content = "You need to use an API key in the Authorization header."
        async with Client(FastMCPTransport(mcp)) as client:
            # Save
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": save_content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            saved_ids = [
                line.strip()
                for line in save_result.content[0].text.strip().split("\n")
                if line.strip()
            ]
            assert len(saved_ids) >= 1, "Should have at least one memory id"
            saved_id = saved_ids[0]

            # Recall
            recall_result = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert recall_result.is_error is False
            recall_text = recall_result.content[0].text
            # The saved memory id should appear in the recall results
            assert saved_id in recall_text, (
                f"Saved id '{saved_id}' not found in recall output: {recall_text}"
            )

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# Error handling — graceful, no tracebacks
# ---------------------------------------------------------------------------


def test_recall_nonexistent_db(tmp_db: Path) -> None:
    """loci_recall on a nonexistent db creates it and returns 'No hits'.

    RelationalStore constructor creates the file and applies migrations,
    so a missing db is not an error — it's just empty.
    """

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_recall",
                {
                    "query": "hello",
                    "db": str(tmp_db.parent / "nonexistent.db"),
                    "provider": "fake",
                },
            )
            # Graceful — tool creates the store and returns empty results.
            assert result.is_error is False
            text = result.content[0].text
            assert "No hits" in text

    asyncio.run(_check())


def test_save_nonexistent_db(tmp_db: Path) -> None:
    """loci_save on a nonexistent db dir returns 'error: ...' string."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_save",
                {
                    "content": "hello world",
                    "db": str(tmp_db.parent / "no_dir" / "db.sqlite"),
                    "provider": "fake",
                },
            )
            # Graceful error string
            assert result.is_error is False
            text = result.content[0].text
            assert text.startswith("error:")

    asyncio.run(_check())


def test_save_empty_content(tmp_db: Path) -> None:
    """loci_save with empty content returns 'error: empty content'."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_save",
                {
                    "content": "",
                    "db": str(tmp_db),
                    "provider": "fake",
                },
            )
            assert result.is_error is False
            text = result.content[0].text
            assert "empty content" in text

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# Explicit taxonomy at save time (topic / category / subcategory)
# ---------------------------------------------------------------------------


def _taxonomy_row(tmp_db: Path, memory_id: str) -> tuple[str, str | None, str | None]:
    """Read (topic_id, category, sub_category) for one memory row."""
    with closing(sqlite3.connect(tmp_db)) as conn:
        row = conn.execute(
            "SELECT topic_id, category, sub_category FROM memories WHERE memory_id = ?",
            (memory_id,),
        ).fetchone()
    assert row is not None, f"memory {memory_id} not found in {tmp_db}"
    return row


def test_save_with_topic_lands_with_that_topic(tmp_db: Path) -> None:
    """loci_save with topic/category/subcategory files them on the row."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_save",
                {
                    "content": "[decision] The loci store uses lemonade-embed.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": "embedding-setup",
                    "category": "ops",
                    "subcategory": "vectors",
                },
            )
            assert result.is_error is False, result.content
            saved_id = result.content[0].text.strip().split("\n")[0]

        topic_id, category, subcategory = _taxonomy_row(tmp_db, saved_id)
        assert topic_id == "embedding-setup"
        assert category == "ops"
        assert subcategory == "vectors"

    asyncio.run(_check())


def test_save_topic_slug_folded_and_capped(tmp_db: Path) -> None:
    """A messy topic folds to the cluster layout's slug shape.

    Case and whitespace/punctuation folds to single hyphens (the same
    slugify the cluster layout uses), and the fold is capped at 60
    characters — the stored topic, the recall header and the folder all
    agree.
    """
    messy = "Build  System!! " + "x" * 80

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_save",
                {
                    "content": "[ops-fact] The build system runs cmake with ninja.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": messy,
                },
            )
            assert result.is_error is False, result.content
            saved_id = result.content[0].text.strip().split("\n")[0]

        topic_id, _category, _subcategory = _taxonomy_row(tmp_db, saved_id)
        # "build-system-" is 13 chars; the fold caps the whole slug at 60.
        assert topic_id == "build-system-" + "x" * 47
        assert len(topic_id) == 60

    asyncio.run(_check())


def test_save_without_topic_falls_back_to_project(tmp_db: Path) -> None:
    """An omitted, empty or whitespace topic falls back to the project name.

    Per the design text the fallback is the project name (slug-folded),
    not the provenance derivation: "" and "   " produce the same topic
    as omitting the parameter entirely — never a blank-looking topic
    row (the cluster codec would reject it at push).
    """
    cases = {
        "omitted": {},
        "empty": {"topic": ""},
        "whitespace": {"topic": "   "},
    }

    async def _check() -> None:
        for name, extra in cases.items():
            async with Client(FastMCPTransport(mcp)) as client:
                result = await client.call_tool(
                    "loci_save",
                    {
                        "content": f"[ops-fact] Fallback {name} case.",
                        "db": str(tmp_db),
                        "provider": "fake",
                        "project": "loci",
                        **extra,
                    },
                )
                assert result.is_error is False, result.content
                saved_id = result.content[0].text.strip().split("\n")[0]

            topic_id, category, subcategory = _taxonomy_row(tmp_db, saved_id)
            assert topic_id == "loci", f"case {name}"
            assert category is None
            assert subcategory is None

    asyncio.run(_check())


def test_save_subcategory_without_category_is_dropped(tmp_db: Path) -> None:
    """A sub-category with no category is dropped, not placed under the topic.

    The sub-category level would otherwise sit directly under the topic
    (ambiguous folder depth); with both set, both survive.
    """

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            orphan = await client.call_tool(
                "loci_save",
                {
                    "content": "[ops-fact] pytest runs with -x in the loci gate.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": "testing",
                    "subcategory": "pytest",
                },
            )
            assert orphan.is_error is False, orphan.content
            orphan_id = orphan.content[0].text.strip().split("\n")[0]

            paired = await client.call_tool(
                "loci_save",
                {
                    "content": "[ops-fact] the gate runs pytest then ruff.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": "testing",
                    "category": "gates",
                    "subcategory": "pytest",
                },
            )
            assert paired.is_error is False, paired.content
            paired_id = paired.content[0].text.strip().split("\n")[0]

        assert _taxonomy_row(tmp_db, orphan_id) == ("testing", None, None)
        assert _taxonomy_row(tmp_db, paired_id) == ("testing", "gates", "pytest")

    asyncio.run(_check())


def test_resave_same_text_different_topic_stays_same_id(tmp_db: Path) -> None:
    """A re-save of identical text under another topic replays, no fork.

    The id hashes the content alone: the second save returns the same
    id, writes no second row, adds no second topic row, and the
    first-save topic is preserved (file-placed-once: a memory is placed
    once and never moved).
    """
    content = "[decision] loci saves name their topic at first save time."

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            first = await client.call_tool(
                "loci_save",
                {
                    "content": content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": "alpha",
                },
            )
            assert first.is_error is False, first.content
            second = await client.call_tool(
                "loci_save",
                {
                    "content": content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "loci",
                    "topic": "beta",
                },
            )
            assert second.is_error is False, second.content

        assert first.content[0].text.strip() == second.content[0].text.strip()
        saved_id = first.content[0].text.strip()
        with closing(sqlite3.connect(tmp_db)) as conn:
            count = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0]
            topic_count = conn.execute("SELECT COUNT(*) FROM topics").fetchone()[0]
            topic_rows = conn.execute("SELECT topic_id FROM topics").fetchall()
        assert count == 1
        assert topic_count == 1  # the replay added no topic row
        assert topic_rows == [("alpha",)]
        topic_id, _category, _subcategory = _taxonomy_row(tmp_db, saved_id)
        assert topic_id == "alpha"

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# Tool param defaults
# ---------------------------------------------------------------------------


def test_tool_default_params(tmp_db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Tools accept their default params (db="mem-core.db", provider="config").

    loci_status with no db param defaults to "mem-core.db" (creates it
    if absent and returns zero counts — graceful).
    """
    # Isolate default mem-core.db creation to tmp_path so it never
    # leaks into the repo root.
    monkeypatch.chdir(tmp_db.parent)

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            # loci_status with no params — defaults to mem-core.db
            result = await client.call_tool("loci_status", {})
            assert result.is_error is False
            # loci_status creates the db if it doesn't exist
            text = result.content[0].text
            assert "memories: 0" in text
            assert "RelationalStore" in text

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# provider validation (N5)
# ---------------------------------------------------------------------------


def test_recall_invalid_provider(tmp_db: Path) -> None:
    """loci_recall with an unknown provider returns a keyed error."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_recall",
                {"query": "hello", "db": str(tmp_db), "provider": "bogus"},
            )
            text = result.content[0].text
            assert "Unknown provider: 'bogus'" in text
            assert "Use 'config' or 'fake'" in text

    asyncio.run(_check())


def test_save_invalid_provider(tmp_db: Path) -> None:
    """loci_save with an unknown provider returns a keyed error."""

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_save",
                {
                    "content": "hello",
                    "db": str(tmp_db),
                    "provider": "bogus",
                },
            )
            text = result.content[0].text
            assert "Unknown provider: 'bogus'" in text
            assert "Use 'config' or 'fake'" in text

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# Project scoping — unscoped default (1.32)
# ---------------------------------------------------------------------------


def test_recall_unscoped_default(tmp_db: Path) -> None:
    """loci_recall default (project="") searches all projects (regression guard).

    Saves memories in two projects (alpha, beta). Calling loci_recall
    WITHOUT a project arg hits the "alpha" memory via unscoped default.
    Calling with explicit project="beta" excludes the alpha memory.
    """

    async def _check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            # Save memory in project "alpha"
            save_alpha = await client.call_tool(
                "loci_save",
                {
                    "content": "Alpha-only secret: the password is foobar.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "alpha",
                },
            )
            assert save_alpha.is_error is False, save_alpha.content
            alpha_ids = [
                line.strip()
                for line in save_alpha.content[0].text.strip().split("\n")
                if line.strip()
            ]
            alpha_id = alpha_ids[0]

            # Save memory in project "beta"
            save_beta = await client.call_tool(
                "loci_save",
                {
                    "content": "Beta-only secret: the password is bazqux.",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "beta",
                },
            )
            assert save_beta.is_error is False, save_beta.content
            beta_ids = [
                line.strip()
                for line in save_beta.content[0].text.strip().split("\n")
                if line.strip()
            ]
            beta_id = beta_ids[0]

            # Recall WITHOUT project arg → unscoped default → should hit BOTH
            recall_unscoped = await client.call_tool(
                "loci_recall",
                {
                    "query": "password",
                    "db": str(tmp_db),
                    "provider": "fake",
                },
            )
            assert recall_unscoped.is_error is False
            unscoped_text = recall_unscoped.content[0].text
            assert alpha_id in unscoped_text, (
                f"Unscoped default missed alpha memory in: {unscoped_text}"
            )
            assert beta_id in unscoped_text, (
                f"Unscoped default missed beta memory in: {unscoped_text}"
            )

            # Recall with explicit project="beta" → should NOT hit alpha
            recall_beta = await client.call_tool(
                "loci_recall",
                {
                    "query": "password",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "beta",
                },
            )
            assert recall_beta.is_error is False
            beta_text = recall_beta.content[0].text
            assert beta_id in beta_text, (
                f"Explicit project=beta missed beta memory in: {beta_text}"
            )
            assert alpha_id not in beta_text, (
                f"Explicit project=beta incorrectly matched alpha memory"
                f" in: {beta_text}"
            )

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# Temporal recall — as_of / as_known_at threading
# ---------------------------------------------------------------------------


def test_recall_as_of(tmp_db: Path) -> None:
    """loci_recall with as_of reaches the recall port: the temporal
    predicate is present in the output and filtering applies."""

    async def _check() -> None:
        content = "You need to use an API key in the Authorization header."
        async with Client(FastMCPTransport(mcp)) as client:
            # Save
            save_result = await client.call_tool(
                "loci_save",
                {
                    "content": content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert save_result.is_error is False, save_result.content
            mem_id = save_result.content[0].text.strip()

            # Patch the memory's event window via direct SQL (fixture isolation).
            store = RelationalStore(str(tmp_db))
            try:
                store._conn.execute(
                    "UPDATE memories SET event_from = ?, event_to = ?"
                    " WHERE memory_id = ?",
                    ("2024-01-01T00:00:00+00:00", "2024-06-01T00:00:00+00:00", mem_id),
                )
                store._conn.commit()
            finally:
                store.close()

            # Recall with as_of inside the window → hit + predicate line.
            inside = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "as_of": "2024-03-01T00:00:00+00:00",
                },
            )
            assert inside.is_error is False, inside.content
            inside_text = inside.content[0].text
            assert mem_id in inside_text, f"expected hit inside window: {inside_text}"
            assert (
                "event_time_predicate: as_of=2024-03-01T00:00:00+00:00" in inside_text
            ), f"predicate missing: {inside_text}"

            # Recall with as_of outside the window → filtered out.
            outside = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "as_of": "2024-09-01T00:00:00+00:00",
                },
            )
            assert outside.is_error is False, outside.content
            outside_text = outside.content[0].text
            assert mem_id not in outside_text, (
                f"expected patched memory filtered out: {outside_text}"
            )

            # No temporal args → memory still recalls (no behavior change).
            plain = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                },
            )
            assert plain.is_error is False, plain.content
            plain_text = plain.content[0].text
            assert mem_id in plain_text, (
                f"plain recall lost memory after temporal calls: {plain_text}"
            )
            assert "predicate" not in plain_text, (
                f"plain recall must not emit predicate lines: {plain_text}"
            )

    asyncio.run(_check())


def test_history_recovers_original_outside_both_shortlists(tmp_db: Path) -> None:
    async def check() -> None:
        query = "deployment"
        provider = build_provider("fake")
        (vector,) = await provider.embed_query([query])
        store, vec_idx, lex_idx = build_store(tmp_db, len(vector))
        assert vec_idx is not None and lex_idx is not None
        original_content = "deployment " + "original procedure " * 60
        with closing(store), closing(vec_idx), closing(lex_idx):
            await store.upsert_topic("topic", "project", "Topic")
            for memory_id, content, embedding, event_from in (
                ("original", original_content, [-x for x in vector], None),
                (
                    "newer",
                    "deployment deployment deployment green",
                    vector,
                    "2026-07-01",
                ),
                ("decoy-1", "deployment decoy a a a", [1.0, *vector[1:]], "2026-07-02"),
                ("decoy-2", "deployment decoy b b b", [1.0, *vector[1:]], "2026-07-03"),
            ):
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        content,
                        embedding,
                        memory_id,
                        "fake",
                        event_from=event_from,
                    )
                )
                await vec_idx.index_memory(memory_id, embedding)
            await store.add_strand("revision", "newer", "original", "supersedes")

            for hits in (
                await store.search_vectors(vector, k=4),
                await store.search_lexical(query, k=4),
            ):
                assert len(hits) == 4
                ids = [hit.memory_id for hit in hits]
                assert ids[0] == "newer"
                assert ids.index("original") >= 2  # recall with k=1 takes two per leg

        async with Client(FastMCPTransport(mcp)) as client:
            recall = await client.call_tool(
                "loci_recall",
                {"query": query, "db": str(tmp_db), "provider": "fake", "k": 1},
            )
            assert "1. newer score=" in recall.content[0].text
            assert "original" not in recall.content[0].text
            fetch = await client.call_tool(
                "loci_fetch",
                {"memory_id": "newer", "db": str(tmp_db), "history": True},
            )
            anchor, original = fetch.content[0].text.split("\n\n")
            assert "memory_id: newer\nlink_type: self\ndirection: anchor" in anchor
            assert original.startswith(
                "memory_id: original\nlink_type: supersedes\ndirection: predecessor\n"
                "strand_id: revision\nevent_from: null\nevent_to: null\ncreated_at: "
            )
            assert original.endswith(original_content)

    asyncio.run(check())


def test_history_cycle_dangling_and_chronological_order(tmp_db: Path) -> None:
    async def check() -> None:
        with closing(RelationalStore(str(tmp_db))) as store:
            await store.upsert_topic("topic", "project", "Topic")
            for memory_id, event_from, created_at in (
                ("anchor", "2026-07-01T03:00:00+04:00", "2026-07-03"),
                ("older", "2026-06-26", "2026-07-01"),
                ("successor-a", "2026-07-01", "2026-07-01"),
                ("successor-b", "2026-07-01", "2026-07-01"),
                ("unrelated", None, "2026-07-02"),
                ("successor-c", "2026-07-01", "2026-06-30"),
            ):
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        "x" * 2100,
                        [1.0],
                        memory_id,
                        "fake",
                        event_from=event_from,
                        created_at=created_at,
                    )
                )
            for strand, source, target in (
                ("01-before", "anchor", "older"),
                ("02-after", "successor-b", "anchor"),
                ("03-after", "successor-a", "anchor"),
                ("04-after", "successor-c", "successor-a"),
                ("05-cycle", "older", "successor-b"),
                ("06-duplicate", "anchor", "older"),
            ):
                await store.add_strand(strand, source, target, "supersedes")
            await store.add_strand("ignored", "anchor", "unrelated", "near")

        with closing(sqlite3.connect(tmp_db)) as conn, conn:
            conn.execute(
                "INSERT INTO strands(strand_id, source_id, target_id, link_type)"
                " VALUES ('broken', 'older', 'missing', 'supersedes')"
            )

        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_fetch",
                {"memory_id": "anchor", "db": str(tmp_db), "history": True},
            )
            output = result.content[0].text
            assert [
                line for line in output.splitlines() if line.startswith("memory_id:")
            ] == [
                f"memory_id: {memory_id}"
                for memory_id in (
                    "older",
                    "anchor",
                    "successor-c",
                    "successor-a",
                    "successor-b",
                )
            ]
            assert "direction: successor\nstrand_id: 02-after" in output
            assert (
                "[dangling supersedes link: strand_id=broken, memory_id=missing]"
                in output
            )
            assert (
                output.count("[content truncated, use fetch_max_chars to adjust]") == 5
            )
            assert "x" * 2049 not in output
            missing = await client.call_tool(
                "loci_fetch",
                {"memory_id": "missing", "db": str(tmp_db), "history": True},
            )
            assert missing.content[0].text == "error: unknown memory id: missing"

    asyncio.run(check())


@pytest.mark.parametrize(
    ("anchor_content_length", "extra_versions"), [(256, 0), (3000, 127)]
)
def test_history_budget_includes_anchor_and_markers(
    tmp_db: Path,
    monkeypatch: pytest.MonkeyPatch,
    anchor_content_length: int,
    extra_versions: int,
) -> None:
    settings = get_settings()
    settings = settings.model_copy(
        update={
            "retrieval": settings.retrieval.model_copy(
                update={"fetch_max_chars": None, "fetch_history_max_chars": 2048}
            )
        }
    )
    monkeypatch.setattr("loci.server.get_settings", lambda: settings)

    async def check() -> None:
        with closing(RelationalStore(str(tmp_db))) as store:
            await store.upsert_topic("topic", "project", "Topic")
            for memory_id, content, date in (
                ("older", "o" * 1800, "2026-07-01"),
                ("anchor", "a" * anchor_content_length, None),
            ):
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        content,
                        [1.0],
                        memory_id,
                        "fake",
                        event_from=date,
                    )
                )
            await store.add_strand("revision", "anchor", "older", "supersedes")
            for version in range(extra_versions):
                memory_id = f"version-{version}"
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        "other version",
                        [1.0],
                        memory_id,
                        "fake",
                    )
                )
                await store.add_strand(memory_id, "anchor", memory_id, "supersedes")

        async with Client(FastMCPTransport(mcp)) as client:
            result = await client.call_tool(
                "loci_fetch",
                {"memory_id": "anchor", "db": str(tmp_db), "history": True},
            )
            output = result.content[0].text
            assert len(output) <= 2048
            assert output.startswith(
                "memory_id: anchor\nlink_type: self\ndirection: anchor"
            )
            assert "memory_id: older" not in output
            assert output.endswith("[history truncated: response character limit]")
            assert ("[history truncated: 128-entry limit]" in output) == bool(
                extra_versions
            )

    asyncio.run(check())


# ---------------------------------------------------------------------------
# Cache eviction order (LRU move-to-end on hit)
# ---------------------------------------------------------------------------


def test_cache_eviction_order_lru(tmp_path: Path) -> None:
    """Cache eviction removes LEAST recently used, not FIFO.

    Fills the cache with 9 distinct (db, dim) keys (cap 8).
    Re-accesses key 1 (moving it to end/MRU). Inserts key 9.
    Key 1 survives; key 2 (never re-accessed) is evicted.
    """

    async def _check() -> None:
        from loci.server import (
            _cache_build_store_async,
            _store_cache,
            cache_clear,
        )

        provider = build_provider("fake")
        dim = await provider.dim()

        cache_clear()
        try:
            # Create 9 distinct databases.
            db_paths = [str(tmp_path / f"test_{i}.db") for i in range(1, 10)]

            # Build keys 1..8 to fill the cache to capacity.
            for db_path in db_paths[:8]:
                await _cache_build_store_async(db_path, dim)

            # Cache is now full with keys 1..8.
            assert len(_store_cache) == 8

            # Verify key 1 (db_paths[0]) is at the head (oldest insertion).
            oldest_key = next(iter(_store_cache))
            assert db_paths[0] in oldest_key[0]

            # Re-access key 1 → moves to end (MRU). Now key 2 is at head.
            await _cache_build_store_async(db_paths[0], dim)
            oldest_key = next(iter(_store_cache))
            assert db_paths[1] in oldest_key[0], (
                f"Expected key 2 at head after re-access, got {oldest_key}"
            )

            # Insert key 9 → should evict key 2 (now LRU/head).
            await _cache_build_store_async(db_paths[8], dim)

            # Assert: key 1 survives (was re-accessed), key 2 is evicted.
            key1 = (db_paths[0], dim)
            key2 = (db_paths[1], dim)
            assert key1 in _store_cache, (
                f"Key 1 should survive (was re-accessed). Cache keys: "
                f"{[k[0] for k in _store_cache.keys()]}"
            )
            assert key2 not in _store_cache, (
                f"Key 2 should be evicted (LRU). Cache keys: "
                f"{[k[0] for k in _store_cache.keys()]}"
            )
        finally:
            cache_clear()

    asyncio.run(_check())


# ---------------------------------------------------------------------------
# LC.1 — recall output: header fields, cosine, excerpt (plan 2026-12-22 §5.4)
# ---------------------------------------------------------------------------

_EXPECTED_HEADER_FIELDS = ("score", "cos", "topic", "project", "created_at")


def _parse_hit_header(line: str) -> dict[str, str]:
    """Parse ``N. <memory_id> score=… cos=… topic=… project=… created_at=…``.

    Asserts the five header fields are present in that order.  Returns
    the rank and memory id under ``_number``/``_memory_id`` plus one key
    per field.
    """
    number, memory_id, fields_text = line.split(" ", 2)
    chunks = [chunk.partition("=") for chunk in fields_text.split(" ")]
    assert [key for key, _, _ in chunks] == list(_EXPECTED_HEADER_FIELDS), line
    fields = {key: value for key, _, value in chunks}
    return {"_number": number, "_memory_id": memory_id, **fields}


def test_cosine_helper_maps_vector_leg_scores() -> None:
    """cos = 1 - (1 - leg score)²/2: 1.0→1.0, 0.5528→~0.90, 0.6838→~0.95."""
    assert _cosine_from_vector_score(1.0) == 1.0
    assert _cosine_from_vector_score(0.5528) == pytest.approx(0.90, abs=1e-4)
    assert _cosine_from_vector_score(0.6838) == pytest.approx(0.95, abs=1e-4)


def test_excerpt_short_content_is_returned_whole() -> None:
    """Content of at most 240 characters is the whole excerpt, unchanged."""
    content = "You need to use an API key in the Authorization header."
    assert _make_excerpt(content, _query_tokens("authorization")) == content
    assert _make_excerpt("x" * 240, _query_tokens("nope")) == "x" * 240
    assert "\n" not in _make_excerpt("first line\n" + "y" * 300, [])


def test_excerpt_without_query_token_is_first_sentence() -> None:
    """Longer content without a query token yields its first sentence."""
    first = "The loci e2e harness retries a failed flaky step 3 times."
    content = first + " " + "padding sentence " * 30
    assert len(content) > 240
    assert _make_excerpt(content, _query_tokens("completely absent")) == first


def test_excerpt_long_first_sentence_is_cut_at_word_boundary() -> None:
    """The first-sentence fallback cuts over-budget text at a word edge."""
    sentence = " ".join(f"w{i}" for i in range(200))  # ~690 chars, no "."
    excerpt = _make_excerpt(sentence, _query_tokens("absent"))
    assert len(excerpt) <= 240
    assert excerpt.endswith("…")
    body = excerpt[:-1]
    assert sentence.startswith(body)
    assert sentence[len(body)] == " "  # the cut falls between words


def test_excerpt_window_holds_the_query_tokens() -> None:
    """The token window is cut at word boundaries and marked at cut ends."""
    content = "word " * 60 + "needle token " + "word " * 60
    assert len(content) > 240
    excerpt = _make_excerpt(content, _query_tokens("needle token"))
    assert len(excerpt) <= 240
    assert "needle" in excerpt and "token" in excerpt
    assert excerpt.startswith("…") and excerpt.endswith("…")
    body = excerpt[1:-1]
    index = content.find(body)
    assert index > 0 and content[index - 1] == " "
    assert index + len(body) < len(content) and content[index + len(body)] == " "


def test_excerpt_window_prefers_more_distinct_tokens() -> None:
    """The window rule picks the most DISTINCT query tokens, not the
    earliest match (LC.1 reviewer: discriminating test).

    The early region holds only "alpha"; only a window over the later
    "alpha beta" region holds two distinct query tokens, so it must win
    even though an "alpha" match exists earlier.
    """
    content = "alpha " + "filler " * 50 + "alpha beta " + "filler " * 50
    excerpt = _make_excerpt(content, _query_tokens("alpha beta"))
    assert "beta" in excerpt  # absent from every early-window excerpt
    assert len(excerpt) <= 240


def test_recall_hit_header_fields_and_excerpt(tmp_db: Path) -> None:
    """LC.1: the hit header carries the §5.4 fields in order; short
    content becomes the whole excerpt line."""

    async def _check() -> None:
        content = "You need to use an API key in the Authorization header."
        async with Client(FastMCPTransport(mcp)) as client:
            saved = await client.call_tool(
                "loci_save",
                {
                    "content": content,
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert saved.is_error is False, saved.content
            memory_id = saved.content[0].text.strip()

            recall = await client.call_tool(
                "loci_recall",
                {
                    "query": "authorization",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "project": "test",
                },
            )
            assert recall.is_error is False, recall.content
            lines = recall.content[0].text.split("\n")
            header = _parse_hit_header(lines[0])
            assert header["_number"] == "1."
            assert header["_memory_id"] == memory_id
            assert header["project"] == "test"
            # Save-time taxonomy fallback: a save without an explicit
            # topic lands under the project-name slug, not the
            # provenance-derived "uncategorized".
            assert header["topic"] == "test"
            assert header["created_at"].startswith("20")
            assert "T" in header["created_at"]
            # A single memory is always in the vector leg → numeric cosine.
            assert header["cos"] != "-"
            assert len(header["cos"].split(".")[1]) == 4
            # Short content: the whole content is the excerpt line.
            assert lines[1] == "   " + content
            assert len(lines[1]) - 3 <= 240

    asyncio.run(_check())


def test_recall_cos_dash_for_lexical_only_hit(tmp_db: Path) -> None:
    """A hit outside the vector leg's 2k results prints cos=-."""

    async def _check() -> None:
        query = "deployment"
        provider = build_provider("fake")
        (vector,) = await provider.embed_query([query])
        # Unit vector orthogonal to the query vector (Gram-Schmidt on e0).
        dot = vector[0]
        orth = [-dot * v for v in vector]
        orth[0] += 1.0
        norm = sum(x * x for x in orth) ** 0.5
        orth = [x / norm for x in orth]

        def steer(amount: float) -> list[float]:
            return [vector[i] + amount * orth[i] for i in range(len(vector))]

        store, vec_idx, lex_idx = build_store(tmp_db, len(vector))
        assert vec_idx is not None and lex_idx is not None
        with closing(store), closing(vec_idx), closing(lex_idx):
            await store.upsert_topic("topic", "project", "Topic")
            # k=2 → per_leg_k=4.  The vector leg keeps the four steered
            # vectors (distances 0, ~0.10, ~0.15, ~0.29); lex1 (distance
            # ~1.3) falls outside it while matching the query lexically —
            # a fused hit with no vector provenance.
            rows = (
                ("top", vector, "deployment procedure alpha"),
                ("vec2", steer(0.1), "plain unrelated words"),
                ("vec3", steer(-0.15), "other plain content"),
                ("vec4", steer(0.3), "more plain content"),
                ("lex1", steer(-5.0), "deployment deployment deployment green"),
            )
            for memory_id, embedding, content in rows:
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        content,
                        embedding,
                        memory_id,
                        "fake",
                    )
                )
                await vec_idx.index_memory(memory_id, embedding)

        async with Client(FastMCPTransport(mcp)) as client:
            recall = await client.call_tool(
                "loci_recall",
                {"query": query, "db": str(tmp_db), "provider": "fake", "k": 2},
            )
            assert recall.is_error is False, recall.content
            lines = recall.content[0].text.split("\n")
            assert lines[0].startswith("1. top score=")
            top_header = _parse_hit_header(lines[0])
            # Distance 0 → leg score 1.0 → cosine 1.0000.
            assert top_header["cos"] == "1.0000"
            assert top_header["topic"] == "Topic"
            assert top_header["project"] == "project"
            assert top_header["created_at"]
            assert lines[2].startswith("2. lex1 score=")
            lex_header = _parse_hit_header(lines[2])
            assert lex_header["cos"] == "-"
            assert lex_header["topic"] == "Topic"
            # Short contents are their own excerpt lines.
            assert lines[1] == "   deployment procedure alpha"
            assert lines[3] == "   deployment deployment deployment green"
            # The vector-only decoys never reach the fused top 2.
            text = recall.content[0].text
            assert "vec2" not in text and "vec3" not in text and "vec4" not in text

    asyncio.run(_check())


def test_recall_k6_output_stays_under_3kb(tmp_db: Path) -> None:
    """Six hits with max-budget excerpts stay under 3 KB (plan §5.4)."""

    async def _check() -> None:
        provider = build_provider("fake")
        contents = [f"lighthouse memory {n}: " + "violet " * 40 for n in range(6)]
        embeddings = await provider.embed_query(contents)
        store, vec_idx, lex_idx = build_store(tmp_db, len(embeddings[0]))
        assert vec_idx is not None and lex_idx is not None
        with closing(store), closing(vec_idx), closing(lex_idx):
            await store.upsert_topic("topic", "project", "Topic")
            for n, (content, embedding) in enumerate(zip(contents, embeddings)):
                memory_id = f"lh-{n}"
                await store.append(
                    Memory(
                        memory_id,
                        "project",
                        "topic",
                        content,
                        embedding,
                        memory_id,
                        "fake",
                    )
                )
                await vec_idx.index_memory(memory_id, embedding)

        async with Client(FastMCPTransport(mcp)) as client:
            recall = await client.call_tool(
                "loci_recall",
                {
                    "query": "lighthouse violet",
                    "db": str(tmp_db),
                    "provider": "fake",
                    "k": 6,
                },
            )
            assert recall.is_error is False, recall.content
            text = recall.content[0].text
            assert len(text.encode("utf-8")) < 3 * 1024
            lines = text.split("\n")
            headers = [line for line in lines if not line.startswith("   ")]
            excerpts = [line for line in lines if line.startswith("   ")]
            assert len(headers) == 6
            assert len(excerpts) == 6
            for header in headers:
                fields = _parse_hit_header(header)
                assert fields["project"] == "project"
                assert fields["topic"] == "Topic"
                assert fields["created_at"]
            for excerpt in excerpts:
                assert len(excerpt) - 3 <= 240
                assert "lighthouse" in excerpt or "violet" in excerpt

    asyncio.run(_check())
