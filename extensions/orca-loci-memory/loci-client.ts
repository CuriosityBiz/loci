/**
 * loci-client.ts — private stdio JSON-RPC client for the loci MCP server.
 *
 * Plan 2026-12-22 §5.2 wire B: pi event handlers cannot call
 * `ctx.executeTool`, so the extension spawns the loci server itself — from
 * the same mcp.json entry pi uses (command, args, env, cwd) — and speaks
 * newline-delimited JSON-RPC over its stdio. One respawn per session;
 * after that, loci calls stay disabled until the next `session_start`
 * (§4.8). Node built-ins only: this module must stay loadable under
 * `node --test`.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LociCallResult {
  text: string;
  isError: boolean;
}

interface PendingCall {
  resolve: (value: LociCallResult) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface LociClientOptions {
  /** Path to the MCP config holding the `loci` entry. */
  mcpJson?: string;
  /** Database passed to every tools/call. */
  db: string;
  /** Per-call timeout in ms. */
  timeoutMs?: number;
  /** Optional stderr sink (hook.log); never throws. */
  onStderr?: (line: string) => void;
}

const HANDSHAKE_TIMEOUT_MS = 5000;
const DEFAULT_TIMEOUT_MS = 10000;

export class LociClient {
  private opts: LociClientOptions;
  private child: ReturnType<typeof spawn> | null = null;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private respawns = 0;
  private disabled = false;
  private ready = false;
  private closed = false;

  constructor(opts: LociClientOptions) {
    this.opts = opts;
  }

  isReady(): boolean {
    return this.ready && !this.disabled && !this.closed;
  }

  /** Start the server and complete the MCP handshake. */
  async start(): Promise<void> {
    if (this.closed) throw new Error("loci client closed");
    if (this.disabled) throw new Error("loci client disabled");
    const entry = readServerEntry(this.opts.mcpJson);
    const child = spawn(entry.command, entry.args ?? [], {
      cwd: entry.cwd,
      env: { ...process.env, ...(entry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.ready = false;
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      try {
        this.opts.onStderr?.(chunk.toString().trimEnd());
      } catch {
        // a broken log sink must never kill the client
      }
    });
    child.on("exit", () => this.onExit());
    child.on("error", () => this.onExit());
    await this.request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "orca-loci-memory", version: "1" },
      },
      HANDSHAKE_TIMEOUT_MS,
    );
    child.stdin?.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    this.ready = true;
  }

  /** One respawn per session (§4.8). Returns false when spent or closed. */
  async respawn(): Promise<boolean> {
    if (this.disabled || this.closed || this.respawns >= 1) return false;
    this.respawns += 1;
    this.killChild();
    try {
      await this.start();
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  /**
   * tools/call with the configured db injected. Resolves with the tool's
   * text result; rejects on timeout, dead server, or MCP error.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<LociCallResult> {
    if (!this.isReady()) throw new Error("loci client unavailable");
    const payload = { ...args, db: this.opts.db };
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const result = await this.request("tools/call", { name, arguments: payload }, timeoutMs);
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .map((block: { type?: string; text?: string }) =>
        block && block.type === "text" && typeof block.text === "string" ? block.text : "",
      )
      .join("");
    const structured = result?.structuredContent?.result;
    return {
      text: typeof structured === "string" ? structured : text,
      isError: result?.isError === true,
    };
  }

  /** Disable loci calls for the rest of the session. */
  disable(): void {
    this.disabled = true;
  }

  /** Kill the child and settle every pending call. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.killChild();
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("loci client closed"));
    }
    this.pending.clear();
  }

  // -- private ------------------------------------------------------------

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<any> {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error("loci client unavailable"));
    }
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`loci call timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin!.write(line);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onStdout(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not JSON: ignore
      }
      const call = typeof msg?.id === "number" ? this.pending.get(msg.id) : undefined;
      if (!call) continue; // notifications and requests we do not answer
      this.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) {
        call.reject(new Error(msg.error?.message ?? "loci MCP error"));
      } else {
        call.resolve(msg.result);
      }
    }
  }

  private onExit(): void {
    this.ready = false;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("loci server exited"));
    }
    this.pending.clear();
    this.child = null;
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin?.end();
      child.kill();
    } catch {
      // already gone
    }
  }
}

/** One parsed `loci_recall` hit (LC.1 header format, plan §5.4). */
export interface RecallHit {
  memoryId: string;
  score: string;
  /** Cosine text ("0.9494") or "-" for lexical-only hits; "" pre-LC.1. */
  cos: string;
  topic: string;
  project: string;
  createdAt: string;
  /** Excerpt line body; "" when the output predates LC.1. */
  excerpt: string;
}

/**
 * Parse `loci_recall` output: `N. <id> score=… cos=… topic=… project=…
 * created_at=…` headers with their indented excerpt lines. Lines without
 * `cos=` are pre-LC.1 output (id + score only, no excerpt).
 */
export function parseRecallHits(text: string): RecallHit[] {
  const hits: RecallHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = /^(\d+)\.\s+(\S+)\s+(.*)$/.exec(lines[i]);
    if (!header) continue;
    const fields: Record<string, string> = {};
    for (const token of header[3].split(" ")) {
      const eq = token.indexOf("=");
      if (eq > 0) fields[token.slice(0, eq)] = token.slice(eq + 1);
    }
    const hit: RecallHit = {
      memoryId: header[2],
      score: fields.score ?? "",
      cos: fields.cos ?? "",
      topic: fields.topic ?? "",
      project: fields.project ?? "",
      createdAt: fields.created_at ?? "",
      excerpt: "",
    };
    const next = lines[i + 1];
    if (next !== undefined && /^\s+\S/.test(next) && !/^\d+\./.test(next)) {
      hit.excerpt = next.replace(/^\s+/, "");
      i += 1;
    }
    hits.push(hit);
  }
  return hits;
}

/** Read the `loci` entry from an MCP config file. */
export function readServerEntry(mcpJson?: string): {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
} {
  const file = mcpJson ?? join(homedir(), ".pi", "agent", "mcp.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const entry = raw?.mcpServers?.loci;
  if (!entry || typeof entry.command !== "string" || !entry.command) {
    throw new Error(`no loci entry in ${file}`);
  }
  return {
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args : undefined,
    env: entry.env && typeof entry.env === "object" ? entry.env : undefined,
    cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
  };
}