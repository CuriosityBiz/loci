"""MCP tool round-trips against real configured backends (sqlite_vec, lancedb).

Carried over from the tantu repo when the MCP server moved to its own
package.  A standalone instance YAML selects the backend through
``load_settings``; both engines execute the same save/recall/fetch flows.
Fake embeddings keep this suite offline.
"""

from __future__ import annotations

import asyncio
import importlib.util
import os
from collections.abc import Generator
from pathlib import Path

import pytest
from fastmcp import Client
from fastmcp.client.transports import FastMCPTransport
from mem_core import config
from mem_core.config import load_settings

from loci.server import mcp


@pytest.fixture(params=["sqlite_vec", "lancedb"])
def configured_backend(
    request: pytest.FixtureRequest,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Generator[str]:
    """Select a real backend by loading a standalone instance YAML file."""
    backend = str(request.param)
    if backend == "lancedb" and importlib.util.find_spec("lancedb") is None:
        if os.environ.get("MEM_CORE_REQUIRE_LANCEDB") == "1":
            pytest.fail("The required LanceDB test environment lacks its extra")
        pytest.skip("Install the lancedb extra to test the real LanceDB backend")
    # Clear inherited selection so the YAML itself controls this test instance.
    for name in list(os.environ):
        if name.startswith("DYNACONF_VECTOR_INDEX"):
            monkeypatch.delenv(name)
    settings_path = tmp_path / "settings.yaml"
    settings_path.write_text(
        "presets:\n"
        "  test:\n"
        "    model_id: fake\n"
        "    dim: 384\n"
        "    window_tokens: 512\n"
        "    query_prefix: ''\n"
        "active_preset: test\n"
        "batch_size: 32\n"
        "cache_dir: '~/.cache/mem-core-test'\n"
        "fusion:\n"
        "  k: 61\n"
        "retrieval:\n"
        "  k: 3\n"
        "  fetch_max_chars: 2048\n"
        "window_policy: full\n"
        "chunk_cap: 8192\n"
        "source_topics: {}\n"
        "default_topic: uncategorized\n"
        "vector_index:\n"
        f"  store: {'lance' if backend == 'lancedb' else 'sqlite'}\n"
        f"  backend: {backend}\n"
        "  lancedb_path: ''\n"
        "  lancedb_table: memories\n",
        encoding="utf-8",
    )
    settings = load_settings(settings_path)
    assert settings.vector_index.backend == backend
    monkeypatch.setattr(config, "_settings", settings)  # private, no public helper
    yield backend


def test_mcp_discovery_save_recall_fetch_and_duplicate(
    tmp_path: Path, configured_backend: str
) -> None:
    """The real MCP client completes setup and memory round trips on both DBs."""
    db = str(tmp_path / "loci.db")
    original = "Verbatim memory: the lighthouse is violet. Café 東京."

    async def check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            assert {tool.name for tool in await client.list_tools()} == {
                "loci_save",
                "loci_recall",
                "loci_fetch",
                "loci_status",
            }
            args = {
                "content": original,
                "db": db,
                "provider": "fake",
                "project": "alpha",
            }
            saved = await client.call_tool("loci_save", args)
            assert saved.is_error is False
            memory_id = saved.content[0].text.strip()
            assert len(memory_id) == 64, saved.content
            repeated = await client.call_tool("loci_save", args)
            assert repeated.content[0].text.strip() == memory_id
            recalled = await client.call_tool(
                "loci_recall",
                {
                    "query": "lighthouse",
                    "db": db,
                    "provider": "fake",
                    "project": "alpha",
                },
            )
            assert recalled.is_error is False
            assert memory_id in recalled.content[0].text
            fetched = await client.call_tool(
                "loci_fetch", {"memory_id": memory_id, "db": db}
            )
            assert fetched.is_error is False
            assert fetched.content[0].text == original
            status = await client.call_tool("loci_status", {"db": db})
            assert "memories: 1" in status.content[0].text
            excluded = await client.call_tool(
                "loci_recall",
                {
                    "query": "lighthouse",
                    "db": db,
                    "provider": "fake",
                    "project": "beta",
                },
            )
            assert excluded.content[0].text == "No hits"

    asyncio.run(check())


def test_mcp_errors_remain_actionable(tmp_path: Path, configured_backend: str) -> None:
    """Provider, missing-memory and blank-query errors survive backend selection."""
    db = str(tmp_path / "errors.db")

    async def check() -> None:
        async with Client(FastMCPTransport(mcp)) as client:
            invalid = await client.call_tool(
                "loci_save", {"content": "one", "db": db, "provider": "invalid"}
            )
            assert "Unknown provider" in invalid.content[0].text
            missing = await client.call_tool(
                "loci_fetch", {"memory_id": "missing", "db": db}
            )
            assert "unknown memory id" in missing.content[0].text
            blank = await client.call_tool(
                "loci_recall", {"query": " ", "db": db, "provider": "fake"}
            )
            assert blank.content[0].text == "No query provided"

    asyncio.run(check())
