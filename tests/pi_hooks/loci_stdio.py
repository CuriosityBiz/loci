"""One-shot stdio calls to the loci MCP server for the pi-hooks gates.

The extension under test reaches loci through its own private client; the
tests reach the same server the same way, with the standard library only.
The server must stay connected until the reply arrives: closing stdin right
after writing (a plain `printf ... | loci` pipe) lets fastmcp start its
shutdown while the tool call is still embedding, and the call is lost.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

LOCI_REPO = Path(os.environ.get("LOCI_REPO", "/home/trooteye/workspace/loci"))
LOCI_CWD = Path(os.environ.get("LOCI_LOCI_CWD", Path.home() / ".local/share/loci"))
HANDSHAKE_TIMEOUT_S = 60.0


class LociStdioError(RuntimeError):
    pass


def loci_command() -> tuple[list[str], dict[str, str], str | None]:
    """The `loci` entry of ~/.pi/agent/mcp.json when present, else `uv run`.

    Returns `(command, env, cwd)`. The extension reads the same entry, so the
    tests and the extension start the same server with the same embedding
    preset.
    """
    mcp_json = Path(
        os.environ.get("LOCI_MEMORY_MCP_JSON", Path.home() / ".pi/agent/mcp.json")
    )
    try:
        entry = json.loads(mcp_json.read_text())["mcpServers"]["loci"]
        command = [str(entry["command"]), *[str(a) for a in entry.get("args", [])]]
        env = {str(k): str(v) for k, v in (entry.get("env") or {}).items()}
        cwd = entry.get("cwd")
        cwd = str(cwd) if cwd else None
    except (OSError, KeyError, TypeError, ValueError):
        command = ["uv", "run", "--project", str(LOCI_REPO), "loci"]
        env = {"DYNACONF_ACTIVE_PRESET": "lemonade-embed"}
        cwd = str(LOCI_CWD)
    return command, env, cwd


def _environment(env: dict[str, str]) -> dict[str, str]:
    # The owner's shell may export a preset that overrides the server's own
    # settings; the mcp.json entry wins, as it does for the extension's client.
    environ = {k: v for k, v in os.environ.items() if not k.startswith("DYNACONF_")}
    environ.update(env)
    return environ


class LociStdio:
    """A loci server process spoken to over newline-delimited JSON-RPC."""

    def __init__(self, db: str | None = None, timeout_s: float = HANDSHAKE_TIMEOUT_S):
        command, env, cwd = loci_command()
        environ = _environment(env)
        self.db = db or os.environ.get("LOCI_MEMORY_DB", "mem-core.db")
        self.timeout_s = timeout_s
        self._proc = subprocess.Popen(
            command,
            cwd=cwd,
            env=environ,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        self._next_id = 0
        self._request(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "loci-pi-hooks-test", "version": "1"},
            },
        )
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def call(
        self, name: str, arguments: dict | None = None, timeout_s: float | None = None
    ) -> str:
        """`tools/call` result text. `db` is injected from LOCI_MEMORY_DB."""
        args = dict(arguments or {})
        args.setdefault("db", self.db)
        result = self._request(
            "tools/call", {"name": name, "arguments": args}, timeout_s
        )
        blocks = result.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if isinstance(b, dict))
        if result.get("isError"):
            raise LociStdioError(text or "loci tool error")
        return text

    def close(self) -> None:
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.wait(timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            self._proc.kill()

    def __enter__(self) -> LociStdio:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _send(self, message: dict) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(message) + "\n")
        self._proc.stdin.flush()

    def _request(
        self, method: str, params: dict, timeout_s: float | None = None
    ) -> dict:
        self._next_id += 1
        request_id = self._next_id
        self._send(
            {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        )
        assert self._proc.stdout is not None
        deadline = time.monotonic() + (
            timeout_s if timeout_s is not None else self.timeout_s
        )
        while time.monotonic() < deadline:
            line = self._proc.stdout.readline()
            if not line:
                raise LociStdioError(
                    f"loci server closed stdio while waiting for {method}"
                )
            try:
                message = json.loads(line)
            except ValueError:
                continue  # banner or log line on stdout
            if message.get("id") != request_id:
                continue
            if "error" in message:
                raise LociStdioError(str(message["error"]))
            return message.get("result") or {}
        limit = timeout_s if timeout_s is not None else self.timeout_s
        raise LociStdioError(f"loci {method} timed out after {limit}s")


def call_loci(
    name: str,
    arguments: dict | None = None,
    db: str | None = None,
    timeout_s: float = 120.0,
) -> str:
    """One tool call on a fresh server; the server is closed afterwards."""
    with LociStdio(db=db) as server:
        return server.call(name, arguments, timeout_s=timeout_s)
