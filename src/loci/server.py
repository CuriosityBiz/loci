"""loci.server — MCP server (fastmcp) for the mem-core memory system.

Exposes four thin tools over mem_core:

* ``loci_status`` — memory store statistics (counts + path).
* ``loci_recall`` — hybrid retrieval (vector + lexical → RRF fusion).
* ``loci_save`` — ingest a single piece of content.
* ``loci_fetch`` — retrieve full content by memory id.

All tools accept optional ``db`` (default "mem-core.db"),
``provider`` (default "config", "fake" or "config"), and
``project`` (default varies by tool — see each tool's docstring) parameters.
``loci_save`` additionally accepts optional ``topic``, ``category``, and
``subcategory`` for explicit taxonomy — normalized at the seam (see its
docstring and :func:`_save_taxonomy`).

Tool bodies are thin: argument handling + core calls + string formatting.
No math, SQL, or hashing in tool bodies.

Process-level store cache
-------------------------
A small LRU cache (max 8 entries) stores (store, vec_idx, lex_idx) tuples
keyed by ``(db_path, dim)`` to avoid rebuilding vector indexes on every
MCP tool call.  Cache entries are not closed after use — ``close()`` on
cached objects is a no-op to keep them reusable across calls in the
long-lived MCP server process.  The cache is process-local (fine for
pytest workers) and invalidated when ``cache_clear()`` is called.
"""

from __future__ import annotations

import asyncio
import re
import threading
from datetime import UTC, datetime
from typing import Any

from fastmcp import FastMCP
from mem_core.config import RetrievalConfig, get_settings
from mem_core.fusion.rrf_fusion import RRFFusionPolicy
from mem_core.lexical.fts5_index import FTS5Index
from mem_core.search import LocalSearch
from mem_core.storage.relational_store import (
    HistoryEntry,
    RelationalStore,
    SupersedesHistory,
)
from mem_core.storer import Storer
from mem_core.sync.layout import slugify
from mem_core.types import Provenance, Scope, VerbatimRecord
from mem_core.vector.sqlite_vec_index import SqliteVecIndex
from mem_core.wiring import build_provider, build_store

try:
    from mem_core.vector.lancedb_index import LanceDBIndex
except ImportError:  # pragma: no cover
    LanceDBIndex = None  # type: ignore[assignment,misc]

# ---------------------------------------------------------------------------
# Process-level store cache (one dict + lock per-process)
# ---------------------------------------------------------------------------

# Cache capacity — default 8, read from settings at runtime.
_store_cache: dict[tuple[str, int], tuple[Any, Any, Any]] = {}
_store_cache_lock: threading.Lock = threading.Lock()


def cache_clear() -> None:
    """Drain the store cache.  Call from a test's teardown only."""
    with _store_cache_lock:
        _store_cache.clear()


async def _cache_build_store_async(
    db_path: str, dim: int
) -> tuple[RelationalStore, SqliteVecIndex | LanceDBIndex, FTS5Index]:
    """Build (store, vec_idx, lex_idx) with LRU-capped cache.

    Eviction moves the accessed key to the end (LRU); the
    first-in entry is pruned when the cap is hit.

    Concurrent-miss safety: if another caller inserts the same key
    while we are building outside the lock, the builder re-checks
    after reacquiring the lock and closes its own resources if the
    race was lost.
    """
    key: tuple[str, int] = (db_path, dim)
    with _store_cache_lock:
        cached = _store_cache.get(key)
        if cached is not None:
            # Move to end for LRU: remove and re-insert to refresh recency.
            _store_cache[key] = _store_cache.pop(key)
            for obj in cached:
                if obj is not None:
                    setattr(obj, "_cache_key", key)
            return cached

    # Cache miss — run blocking I/O in a thread.
    store, vec_idx, lex_idx = await asyncio.to_thread(build_store, db_path, dim)
    result: tuple[RelationalStore, SqliteVecIndex | LanceDBIndex, FTS5Index] = (
        store,
        vec_idx,
        lex_idx,
    )
    with _store_cache_lock:
        if key in _store_cache:
            # Another caller won the race — close our resources.
            store.close()
            if vec_idx is not None:
                vec_idx.close()
            if lex_idx is not None:
                lex_idx.close()
            for obj in _store_cache[key]:
                if obj is not None:
                    setattr(obj, "_cache_key", key)
            return _store_cache[key]
        settings = get_settings()
        cap = getattr(settings.vector_index, "store_cache_max", 8)
        if len(_store_cache) >= cap:
            # Remove the first (oldest) entry — LRU eviction with
            # move-to-end on hit.
            oldest_key = next(iter(_store_cache))
            _store_cache.pop(oldest_key, None)
        _store_cache[key] = result
        for obj in result:
            if obj is not None:
                setattr(obj, "_cache_key", key)
    return result


mcp = FastMCP(name="loci")


def main() -> None:
    """Run the MCP server over stdio (console entry point)."""
    mcp.run()


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


@mcp.tool()
async def loci_status(
    db: str = "mem-core.db",
) -> str:
    """Show memory store statistics.

    Prints row counts for memories/topics/strands, the database path,
    and the store type.
    """
    try:
        store = RelationalStore(db)
        try:
            counts = store.counts()
        finally:
            store.close()
        lines = [
            f"memories: {counts['memories']}",
            f"topics: {counts['topics']}",
            f"strands: {counts['strands']}",
            f"db: {db}",
            "store: RelationalStore",
        ]
        return "\n".join(lines)
    except Exception as exc:
        return f"error: {exc}"


# ---------------------------------------------------------------------------
# Recall output helpers (plan 2026-12-22 §5.4, segment LC.1)
# ---------------------------------------------------------------------------

# Excerpt budget for one hit: the excerpt line body (without its
# two-space indent) is at most this many characters and never holds a
# line break.  Ellipsis markers count inside the budget.
_EXCERPT_MAX_CHARS = 240

_WORD_RE = re.compile(r"\w+")
_SENTENCE_END_RE = re.compile(r"[.!?]")


def _cosine_from_vector_score(leg_score: float) -> float:
    """Convert a vector-leg score to cosine similarity.

    The vector leg scores a hit ``1 - L2_distance`` on L2-normalised
    vectors (mem_core.types.Hit).  For unit vectors ``L2**2 = 2 - 2*cos``,
    so with ``d = 1 - leg_score`` the cosine is ``1 - d**2 / 2``:
    1.0 maps to 1.0, 0.5528 to ~0.90 and 0.6838 to ~0.95 (plan §5.4).
    """
    d = 1.0 - leg_score
    return 1.0 - d * d / 2.0


def _query_tokens(query: str) -> list[str]:
    r"""Lower-cased word tokens of *query*.

    The same tokenisation FTS5 uses for queries — ``fts5_escape``
    (mem_core.lexical.fts5_index) extracts ``re.findall(r"\w+", query)``.
    """
    return [token.lower() for token in _WORD_RE.findall(query)]


def _first_sentence_excerpt(text: str) -> str:
    """First sentence of *text*, cut at a word boundary when over budget.

    Fallback for content that holds no query token — a hit found by the
    vector leg only.  A cut end is marked with an ellipsis that counts
    inside the excerpt budget.
    """
    match = _SENTENCE_END_RE.search(text)
    sentence = text[: match.end()] if match else text
    if len(sentence) <= _EXCERPT_MAX_CHARS:
        return sentence
    keep = sentence[: _EXCERPT_MAX_CHARS - 1]
    boundary = max(keep.rfind(" "), keep.rfind("\t"))
    if boundary > 0:
        keep = keep[:boundary]
    return keep + "…"


def _token_window_excerpt(
    text: str, words: list[tuple[int, int]], query_set: set[str]
) -> str:
    """Window of *text* holding the most distinct query tokens.

    *words* are the (start, end) spans of the word tokens of *text*.
    The window is cut at word boundaries and holds at most
    ``_EXCERPT_MAX_CHARS`` characters including its ellipsis markers
    (two are reserved up front).  Ties prefer the earlier window.
    """
    budget = _EXCERPT_MAX_CHARS - 2
    is_query = [text[start:end].lower() in query_set for start, end in words]
    best_key = (-1, 0)
    best_start = best_end = 0
    for i, (start, _) in enumerate(words):
        seen: set[str] = set()
        end = start
        for j in range(i, len(words)):
            word_start, word_end = words[j]
            if j > i and word_end - start > budget:
                break
            if is_query[j]:
                seen.add(text[word_start:word_end].lower())
            end = word_end
        key = (len(seen), -start)
        if key > best_key:
            best_key = key
            best_start, best_end = start, end
    excerpt = text[best_start:best_end]
    if best_start > 0:
        excerpt = "…" + excerpt
    if best_end < len(text):
        excerpt += "…"
    if len(excerpt) > _EXCERPT_MAX_CHARS:  # pathological word over budget
        excerpt = excerpt[: _EXCERPT_MAX_CHARS - 1] + "…"
    return excerpt


def _make_excerpt(content: str, query_tokens: list[str]) -> str:
    """Build the excerpt body for one recall hit (plan §5.4).

    The whole content when it is at most ``_EXCERPT_MAX_CHARS``
    characters; otherwise the window holding the most distinct query
    tokens (cut at word boundaries), or — when the content holds no
    query token, as for a vector-leg-only hit — its first sentence.
    Line breaks never appear in the result; a cut end is marked "…".
    """
    text = content.replace("\r", " ").replace("\n", " ")
    if len(text) <= _EXCERPT_MAX_CHARS:
        return text
    words = [(m.start(), m.end()) for m in _WORD_RE.finditer(text)]
    text_tokens = {text[start:end].lower() for start, end in words}
    query_set = {token for token in query_tokens if token in text_tokens}
    if query_set:
        return _token_window_excerpt(text, words, query_set)
    return _first_sentence_excerpt(text)


@mcp.tool()
async def loci_recall(
    query: str = "",
    db: str = "mem-core.db",
    provider: str = "config",
    project: str = "",
    k: int | None = None,
    as_of: str | None = None,
    as_known_at: str | None = None,
) -> str:
    """Search the mem-core memory store for relevant memories.

    Hybrid retrieval: vector + lexical (BM25) → RRF fusion → top-k hits.

    Output: one header line and one excerpt line per hit —
    ``N. <id> score=<rrf> cos=<cosine|-> topic=<topic> project=<project>
    created_at=<created_at>`` followed by a two-space-indented excerpt
    of at most 240 characters (plan 2026-12-22 §5.4).  ``cos`` is the
    vector-leg score converted to cosine; ``-`` for lexical-only hits.

    Args:
        query: Search query text.
        db: Path to the SQLite database file (default: "mem-core.db").
        provider: Embedding provider — "config" (real ST) or "fake"
            (offline deterministic).
        project: Project scope for search filtering. Default ""
            (global/unscoped — searches all projects).
        k: Number of results to return (default from config).
        as_of: Event-time filter — keep memories whose event window
            (event_from/event_to) contains this ISO-8601 timestamp.
        as_known_at: Transaction-time filter — keep memories known at
            this ISO-8601 timestamp (created_at/expired_at).
    """
    try:
        if not query.strip():
            return "No query provided"
        provider_instance = build_provider(provider)
        dim = await provider_instance.dim()
        store, vec_idx, lex_idx = await _cache_build_store_async(db, dim)
        try:
            fusion = RRFFusionPolicy()
            scope = Scope(project=project) if project else None
            search = LocalSearch(
                provider=provider_instance,
                store=store,
                fusion=fusion,
                embedder_id=await provider_instance.model_id(),
                scope=scope,
            )
            hits, explanation = await search.search(
                query, k=k, scope=scope, as_of=as_of, as_known_at=as_known_at
            )

            if not hits:
                return "No hits"

            # Plan §5.4 (LC.1): every hit also carries cosine, topic,
            # project, created_at and a matched excerpt.  cos comes from
            # the vector leg's scores ("-" for lexical-only hits); the
            # rest from one find_memory per hit plus the topic map.
            vector_scores = {leg.memory_id: leg.score for leg in explanation.vector_leg}
            topic_names = {
                topic_id: name for topic_id, name, *_ in await store.list_topics()
            }
            query_tokens = _query_tokens(query)
            lines = []
            for i, hit in enumerate(hits, start=1):
                memory = await store.find_memory(hit.memory_id)
                if memory is None:
                    lines.append(
                        f"{i}. {hit.memory_id} score={hit.score:.4f}"
                        " cos=- topic=- project=- created_at=-"
                    )
                    lines.append("   -")
                    continue
                leg_score = vector_scores.get(hit.memory_id)
                cos_text = (
                    "-"
                    if leg_score is None
                    else f"{_cosine_from_vector_score(leg_score):.4f}"
                )
                topic = topic_names.get(memory.topic_id, memory.topic_id)
                lines.append(
                    f"{i}. {hit.memory_id} score={hit.score:.4f}"
                    f" cos={cos_text} topic={topic} project={memory.project}"
                    f" created_at={memory.created_at}"
                )
                lines.append("   " + _make_excerpt(memory.content, query_tokens))
            if explanation.event_time_predicate:
                lines.append(
                    f"event_time_predicate: {explanation.event_time_predicate}"
                )
            if explanation.transaction_time_predicate:
                lines.append(
                    f"transaction_time_predicate: "
                    f"{explanation.transaction_time_predicate}"
                )
            return "\n".join(lines)
        finally:
            if vec_idx is not None and not getattr(vec_idx, "_cache_key", None):
                vec_idx.close()
            if lex_idx is not None and not getattr(lex_idx, "_cache_key", None):
                lex_idx.close()
            if not getattr(store, "_cache_key", None):
                store.close()
    except Exception as exc:
        return f"error: {exc}"


# Save-time taxonomy normalization (item 33).  The topic is folded with
# the cluster layout's own slugify (case-folded, ≤60 chars, single
# hyphens, never a Windows reserved name) so the stored topic, the
# recall header and the cluster folder always agree.  An empty or
# whitespace-only topic falls back to the slug of the project name,
# and finally to "uncategorized" when even that folds to nothing.
# Category and sub-category are stripped and None when empty — never
# "".  A sub-category without a category is dropped: its folder level
# would sit directly under the topic (ambiguous depth).

_TAXONOMY_FALLBACK_TOPIC = "uncategorized"


def _normalize_topic(topic: str | None, project: str) -> str:
    """Fold an explicit save topic into a safe slug, with fallbacks.

    Args:
        topic: The caller-supplied topic (None or blank allowed).
        project: Project scope; its slug is the fallback when the
            topic folds to nothing.

    Returns:
        A non-empty slug: the folded topic, else the folded project,
        else ``"uncategorized"``.
    """
    return slugify(topic or "") or slugify(project) or _TAXONOMY_FALLBACK_TOPIC


def _clean_taxon(value: str | None) -> str | None:
    """Strip a category/sub-category value; None when nothing remains."""
    return value.strip() if value and value.strip() else None


def _save_taxonomy(
    topic: str | None,
    category: str | None,
    subcategory: str | None,
    project: str,
) -> tuple[str, str | None, str | None]:
    """Normalize loci_save taxonomy arguments into stored values.

    Args:
        topic: Caller-supplied topic (may be None or blank).
        category: Caller-supplied category (may be None or blank).
        subcategory: Caller-supplied sub-category (may be None or blank).
        project: Project scope; the topic fallback source.

    Returns:
        ``(topic, category, subcategory)`` — the topic always folds to
        a non-empty slug; category is stripped or None; subcategory
        survives only together with a set category.
    """
    folded_category = _clean_taxon(category)
    folded_subcategory = _clean_taxon(subcategory) if folded_category else None
    return _normalize_topic(topic, project), folded_category, folded_subcategory


@mcp.tool()
async def loci_save(
    content: str,
    source_uri: str | None = None,
    db: str = "mem-core.db",
    provider: str = "config",
    project: str = "default",
    topic: str | None = None,
    category: str | None = None,
    subcategory: str | None = None,
) -> str:
    """Ingest a single piece of content into the mem-core memory store.

    Wraps the content in a single VerbatimRecord (source_uri defaults
    to ``"loci://save"``), chunks it, embeds it, and stores it.
    Returns all memory ids (newline-joined), one per chunk.

    Args:
        content: The text content to save.
        source_uri: Provenance URI (default ``"loci://save"``).
        db: Path to the SQLite database file (default: "mem-core.db").
        provider: Embedding provider — "config" (real ST) or "fake"
            (offline deterministic).
        project: Project scope (default: "default").
        topic: Topic id for the record.  Folded to a safe slug (the
            cluster layout's slugify: case-folded, ≤60 chars, single
            hyphens).  When omitted or blank the project name is used,
            and "uncategorized" when even that folds to nothing.  Set
            at first save: a re-save of identical text replays the
            existing id and keeps the first topic — memories are placed
            once and never moved.
        category: Optional category; stripped, None when blank.
        subcategory: Optional sub-category; stripped, None when blank.
            Dropped when category is unset (no sub-category level
            directly under the topic).

    Returns:
        Newline-joined memory ids, one per chunk produced by the
        chunker.  A single content block typically produces one chunk,
        yielding one memory id.
    """
    try:
        if not content.strip():
            return "error: empty content"

        source_uri = source_uri or "loci://save"
        topic_value, category_value, subcategory_value = _save_taxonomy(
            topic, category, subcategory, project
        )
        provider_instance = build_provider(provider)
        dim = await provider_instance.dim()
        store, vec_idx, lex_idx = await _cache_build_store_async(db, dim)
        try:
            # Build a single VerbatimRecord from the content.
            # Memory id is deterministic; a single content block
            # produces one chunk → one memory id.
            record = VerbatimRecord(
                id="loci:save:0",
                content=content,
                provenance=Provenance(
                    source_uri=source_uri, span=None, observed_at=None
                ),
                role="assistant",
                category=category_value,
                subcategory=subcategory_value,
            )
            records = [record]
            storer = Storer(
                records,
                store,
                provider_instance,
                project=project,
                vector_index=vec_idx,
                topic=topic_value,
            )
            ids = await storer.ingest()
            if not ids:
                return "error: no memory ids returned"
            return "\n".join(ids)
        finally:
            if vec_idx is not None and not getattr(vec_idx, "_cache_key", None):
                vec_idx.close()
            if lex_idx is not None and not getattr(lex_idx, "_cache_key", None):
                lex_idx.close()
            if not getattr(store, "_cache_key", None):
                store.close()
    except Exception as exc:
        return f"error: {exc}"


_CONTENT_TRUNCATED = "\n[content truncated, use fetch_max_chars to adjust]"
_HISTORY_SIZE_MARKER = "[history truncated: response character limit]"
_HISTORY_ENTRY_MARKER = "[history truncated: 128-entry limit]"


def _fetch_content(content: str, max_chars: int | None) -> str:
    if max_chars is not None and len(content) > max_chars:
        return content[:max_chars] + _CONTENT_TRUNCATED
    return content


def _format_history_entry(entry: HistoryEntry, max_chars: int | None) -> str:
    memory = entry.memory
    event_from = memory.event_from if memory.event_from is not None else "null"
    return "\n".join(
        (
            f"memory_id: {memory.memory_id}",
            f"link_type: {'self' if entry.strand_id is None else 'supersedes'}",
            f"direction: {entry.direction}",
            f"strand_id: {entry.strand_id if entry.strand_id is not None else 'null'}",
            f"event_from: {event_from}",
            f"event_to: {memory.event_to if memory.event_to is not None else 'null'}",
            f"created_at: {memory.created_at}",
            "content:",
            _fetch_content(memory.content, max_chars),
        )
    )


def _history_date_key(value: str | None) -> tuple[int, str]:
    if value is None:
        return 2, ""
    try:
        timestamp = datetime.fromisoformat(value)
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=UTC)
        return 0, timestamp.astimezone(UTC).isoformat()
    except ValueError, OverflowError:
        # Imported timestamps may be unparseable. Keep their order deterministic.
        return 1, value


def _format_history(history: SupersedesHistory, config: RetrievalConfig) -> str:
    markers = []
    if history.truncated:
        markers.append(_HISTORY_ENTRY_MARKER)
    if history.dangling_count:
        markers.append(f"[dangling supersedes links: {history.dangling_count}]")
    # Reserve space for the size marker even before deciding which blocks fit.
    marker_reserve = sum(len(marker) + 2 for marker in (*markers, _HISTORY_SIZE_MARKER))
    remaining = config.fetch_history_max_chars - marker_reserve

    anchor, *neighbors = history.entries
    anchor_block = _format_history_entry(anchor, config.fetch_max_chars)
    omitted = len(anchor_block) > remaining
    selected = [(anchor, anchor_block[:remaining])]
    remaining -= len(selected[0][1])

    for entry in neighbors:
        block = _format_history_entry(entry, config.fetch_max_chars)
        if len(block) + 2 <= remaining:
            selected.append((entry, block))
            remaining -= len(block) + 2
        else:
            omitted = True
    selected.sort(
        key=lambda pair: (
            _history_date_key(pair[0].memory.event_from),
            _history_date_key(pair[0].memory.created_at),
            pair[0].memory.memory_id,
        )
    )
    blocks = [block for _, block in selected]
    for strand_id, neighbor_id in history.dangling:
        marker = (
            f"[dangling supersedes link: strand_id={strand_id},"
            f" memory_id={neighbor_id}]"
        )
        if len(marker) + 2 <= remaining:
            blocks.append(marker)
            remaining -= len(marker) + 2
        else:
            omitted = True
    if omitted or history.dangling_count > len(history.dangling):
        markers.append(_HISTORY_SIZE_MARKER)
    return "\n\n".join([*blocks, *markers])


@mcp.tool()
async def loci_fetch(
    memory_id: str,
    db: str = "mem-core.db",
    history: bool = False,
) -> str:
    """Fetch full content for a single memory by id.

    Returns the verbatim content stored for *memory_id*.  If
    ``fetch_max_chars`` is set in settings and the content exceeds
    that limit, the output is truncated with a marker.

    Args:
        memory_id: The memory identifier to fetch.
        db: Path to the SQLite database file (default: "mem-core.db").
        history: Include connected supersedes history in both directions.
            Entries are ordered by event time, with unknown dates last.
            The requested memory is always included. The response is bounded
            by 128 memories and the configured ``fetch_history_max_chars``.
    """
    store: RelationalStore | None = None
    try:
        store = RelationalStore(db)
        if history:
            result = await store.find_supersedes_history(memory_id)
            if result is None:
                return f"error: unknown memory id: {memory_id}"
            return _format_history(result, get_settings().retrieval)
        memory = await store.find_memory(memory_id)
        if memory is None:
            return f"error: unknown memory id: {memory_id}"
        return _fetch_content(memory.content, get_settings().retrieval.fetch_max_chars)
    except Exception as exc:
        return f"error: {exc}"
    finally:
        if store is not None:
            store.close()
