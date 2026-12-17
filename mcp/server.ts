#!/usr/bin/env bun
// Local authenticated stdio MCP server with full access to:
//   - zack.md live Cloudflare infrastructure (Stats & Visits SQLite DOs, WORK KV, worklog review)
//   - GitHub (via local authenticated `gh` CLI)
//   - Cloudflare (via local authenticated `cf` CLI)
//   - Local repositories & files under ~/Projects (git, read/write, search, shell)
//
// Usage:
//   STATS_INGEST_SECRET=... bun mcp/server.ts
//   (or store STATS_INGEST_SECRET=... in ~/.config/zack-md/mcp.env)

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Load optional ~/.config/zack-md/mcp.env without overwriting existing env vars.
const ENV_FILE = join(homedir(), ".config", "zack-md", "mcp.env");
if (existsSync(ENV_FILE)) {
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]!]) {
      process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

const SITE_URL = (process.env.ZACK_MD_URL || "https://zack.md").replace(/\/+$/, "");
const INGEST_SECRET = process.env.STATS_INGEST_SECRET || "";
const PROJECTS_ROOT = resolve(process.env.PROJECTS_ROOT || join(homedir(), "Projects"));
const REPO_ROOT = resolve(new URL("..", import.meta.url).pathname);

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "zack-infra-local", version: "1.0.0" };

// ---------- helpers ----------

async function runCmd(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.timeoutMs) {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
    }, opts.timeoutMs);
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  return { exitCode, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
}

async function siteApi(path: string, init: RequestInit = {}): Promise<unknown> {
  if (!INGEST_SECRET) {
    throw new Error(`STATS_INGEST_SECRET is not set. Set it in env or ${ENV_FILE}.`);
  }
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${INGEST_SECRET}`);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(`${SITE_URL}${path}`, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`);
  }
  return parsed;
}

function resolveProjectPath(relOrAbs: string): string {
  const target = relOrAbs.startsWith("/") ? resolve(relOrAbs) : resolve(PROJECTS_ROOT, relOrAbs);
  return target;
}

function textResult(data: unknown, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

// ---------- tool definitions ----------

const TOOLS = [
  // --- zack.md live Durable Objects, KV, Review ---
  {
    name: "site_stats_summary",
    description: "Fetch live aggregated GitHub stats from the Stats SQLite Durable Object on zack.md.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "site_stats_cursor",
    description: "Fetch the current sync cursor, backfill timestamp, and row counts from the Stats Durable Object.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "site_do_sql",
    description:
      "Execute parameterized SQL (read or write) directly against the 'stats' or 'visits' SQLite Durable Object on zack.md.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["stats", "visits"], description: "Which SQLite Durable Object to query." },
        sql: { type: "string", description: "SQL statement to execute." },
        params: { type: "array", items: {}, description: "Optional bound parameters." },
      },
      required: ["target", "sql"],
    },
  },
  {
    name: "site_kv_list",
    description: "List keys and metadata in the zack.md WORK KV namespace.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Optional key prefix filter (e.g. 'd:')." },
      },
    },
  },
  {
    name: "site_kv_get",
    description: "Read a value and metadata by key from the zack.md WORK KV namespace.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
  {
    name: "site_kv_put",
    description: "Write a key/value pair (and optional metadata) to the zack.md WORK KV namespace.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        value: { description: "String or JSON value to store." },
        metadata: { type: "object", description: "Optional KV metadata object." },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "site_kv_delete",
    description: "Delete a key from the zack.md WORK KV namespace.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
  {
    name: "site_review_list",
    description: "List pending, approved, and rejected worklog session cards (with privacy scan results).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "site_review_decide",
    description: "Approve, reject, or undo a worklog session card by its 12-char hex ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "12-character hex card ID." },
        action: { type: "string", enum: ["approve", "reject", "undo"] },
      },
      required: ["id", "action"],
    },
  },
  {
    name: "site_run_script",
    description: "Run one of the site's package.json scripts (index, check, stats, stats:backfill, deploy).",
    inputSchema: {
      type: "object",
      properties: {
        script: { type: "string", enum: ["index", "check", "stats", "stats:backfill", "deploy"] },
      },
      required: ["script"],
    },
  },

  // --- GitHub CLI ---
  {
    name: "gh_exec",
    description:
      "Run any GitHub CLI (`gh`) command using the local authenticated account (repos, PRs, issues, GraphQL, Actions, secrets, releases).",
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments passed to `gh`, e.g. ['pr', 'list', '--repo', 'nvsd/md', '--json', 'number,title'].",
        },
        cwd: { type: "string", description: "Optional working directory (default: md repo)." },
      },
      required: ["args"],
    },
  },

  // --- Cloudflare CLI ---
  {
    name: "cf_exec",
    description:
      "Run any Cloudflare CLI (`cf`) command using the local authenticated profile (Workers, DOs, KV, D1, R2, DNS, Zones, deployments, `cli search`).",
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments passed to `npx cf`, e.g. ['auth', 'whoami'] or ['cli', 'search', 'list dns records'].",
        },
        cwd: { type: "string", description: "Optional working directory (default: md repo)." },
      },
      required: ["args"],
    },
  },

  // --- Local Workspace & Git ---
  {
    name: "workspace_list_repos",
    description: `Discover git repositories under ${PROJECTS_ROOT} with current branch, dirty status, remote, and latest commit.`,
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "workspace_git",
    description: "Run any git command in a repository under the local workspace.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo folder name under ~/Projects or absolute path." },
        args: { type: "array", items: { type: "string" }, description: "Git arguments, e.g. ['status', '-s']." },
      },
      required: ["repo", "args"],
    },
  },
  {
    name: "workspace_read_file",
    description: "Read a text file from the local workspace (optionally sliced by line range).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to ~/Projects or absolute path." },
        startLine: { type: "integer", description: "1-based start line (optional)." },
        endLine: { type: "integer", description: "1-based end line inclusive (optional)." },
      },
      required: ["path"],
    },
  },
  {
    name: "workspace_write_file",
    description: "Create or overwrite a file in the local workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to ~/Projects or absolute path." },
        content: { type: "string", description: "Full file contents." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "workspace_search",
    description: "Search for text across a repository or all of ~/Projects.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search string or regex." },
        path: { type: "string", description: "Optional subfolder under ~/Projects (default: md)." },
      },
      required: ["query"],
    },
  },
  {
    name: "workspace_shell",
    description: "Run a shell command locally (via zsh -lc) in any directory under ~/Projects.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        cwd: { type: "string", description: "Working directory (relative to ~/Projects or absolute; default: md repo)." },
        timeoutMs: { type: "integer", description: "Timeout in ms (default 60000)." },
      },
      required: ["command"],
    },
  },
];

// ---------- tool execution ----------

async function callTool(name: string, args: Record<string, unknown>) {
  try {
    switch (name) {
      case "site_stats_summary": {
        const res = await fetch(`${SITE_URL}/api/stats/summary`);
        return textResult(await res.json(), !res.ok);
      }

      case "site_stats_cursor":
        return textResult(await siteApi("/api/stats/cursor"));

      case "site_do_sql":
        return textResult(
          await siteApi("/api/admin/sql", {
            method: "POST",
            body: JSON.stringify({ target: args.target, sql: args.sql, params: args.params ?? [] }),
          }),
        );

      case "site_kv_list": {
        const qs = typeof args.prefix === "string" ? `?prefix=${encodeURIComponent(args.prefix)}` : "";
        return textResult(await siteApi(`/api/admin/kv${qs}`));
      }

      case "site_kv_get":
        return textResult(await siteApi(`/api/admin/kv/get?key=${encodeURIComponent(String(args.key))}`));

      case "site_kv_put":
        return textResult(
          await siteApi("/api/admin/kv/put", {
            method: "POST",
            body: JSON.stringify({ key: args.key, value: args.value, metadata: args.metadata }),
          }),
        );

      case "site_kv_delete":
        return textResult(
          await siteApi("/api/admin/kv/delete", {
            method: "POST",
            body: JSON.stringify({ key: args.key }),
          }),
        );

      case "site_review_list":
        return textResult(await siteApi("/api/admin/review"));

      case "site_review_decide":
        return textResult(
          await siteApi("/api/admin/review", {
            method: "POST",
            body: JSON.stringify({ id: args.id, action: args.action }),
          }),
        );

      case "site_run_script": {
        const script = String(args.script);
        const env: Record<string, string | undefined> = {};
        if (script === "stats" || script === "stats:backfill") {
          env.STATS_INGEST_SECRET = INGEST_SECRET;
          env.STATS_ENDPOINT = SITE_URL;
          if (!process.env.GITHUB_TOKEN) {
            const tok = await runCmd(["gh", "auth", "token"]);
            if (tok.exitCode === 0 && tok.stdout) env.GITHUB_TOKEN = tok.stdout;
          }
        }
        const res = await runCmd(["bun", "run", script], { cwd: REPO_ROOT, env, timeoutMs: 300_000 });
        return textResult(res, res.exitCode !== 0);
      }

      case "gh_exec": {
        const cliArgs = (Array.isArray(args.args) ? args.args : []).map(String);
        const cwd = typeof args.cwd === "string" ? resolveProjectPath(args.cwd) : REPO_ROOT;
        const res = await runCmd(["gh", ...cliArgs], { cwd, timeoutMs: 120_000 });
        return textResult(res, res.exitCode !== 0);
      }

      case "cf_exec": {
        const cliArgs = (Array.isArray(args.args) ? args.args : []).map(String);
        const cwd = typeof args.cwd === "string" ? resolveProjectPath(args.cwd) : REPO_ROOT;
        const res = await runCmd(["npx", "cf", ...cliArgs], { cwd, timeoutMs: 180_000 });
        return textResult(res, res.exitCode !== 0);
      }

      case "workspace_list_repos": {
        if (!existsSync(PROJECTS_ROOT)) return textResult([]);
        const entries = readdirSync(PROJECTS_ROOT).filter((name) => {
          const full = join(PROJECTS_ROOT, name);
          return statSync(full).isDirectory() && existsSync(join(full, ".git"));
        });
        const repos = await Promise.all(
          entries.map(async (name) => {
            const cwd = join(PROJECTS_ROOT, name);
            const [branch, status, remote, head] = await Promise.all([
              runCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd }),
              runCmd(["git", "status", "--porcelain"], { cwd }),
              runCmd(["git", "remote", "get-url", "origin"], { cwd }),
              runCmd(["git", "log", "-1", "--format=%h %cs %s"], { cwd }),
            ]);
            const dirtyCount = status.stdout ? status.stdout.split("\n").length : 0;
            return {
              name,
              path: cwd,
              branch: branch.stdout || null,
              dirtyFiles: dirtyCount,
              remote: remote.stdout || null,
              latestCommit: head.stdout || null,
            };
          }),
        );
        return textResult(repos);
      }

      case "workspace_git": {
        const cwd = resolveProjectPath(String(args.repo));
        const gitArgs = (Array.isArray(args.args) ? args.args : []).map(String);
        const res = await runCmd(["git", ...gitArgs], { cwd, timeoutMs: 60_000 });
        return textResult(res, res.exitCode !== 0);
      }

      case "workspace_read_file": {
        const full = resolveProjectPath(String(args.path));
        const raw = readFileSync(full, "utf8");
        const start = typeof args.startLine === "number" ? Math.max(1, args.startLine) : 1;
        const end = typeof args.endLine === "number" ? args.endLine : undefined;
        if (start === 1 && end === undefined) return textResult(raw);
        const lines = raw.split("\n");
        const slice = lines.slice(start - 1, end ?? lines.length);
        return textResult(slice.map((l, i) => `${start + i}: ${l}`).join("\n"));
      }

      case "workspace_write_file": {
        const full = resolveProjectPath(String(args.path));
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, String(args.content ?? ""), "utf8");
        return textResult({ ok: true, path: full, bytes: Buffer.byteLength(String(args.content ?? ""), "utf8") });
      }

      case "workspace_search": {
        const query = String(args.query ?? "");
        const target = typeof args.path === "string" ? resolveProjectPath(args.path) : REPO_ROOT;
        const rg = await runCmd(["rg", "-n", "--max-count", "50", "--glob", "!node_modules", "--glob", "!.git", query, target]);
        if (rg.exitCode === 0 || rg.exitCode === 1) {
          return textResult(rg.stdout || "(no matches)");
        }
        const grep = await runCmd(["grep", "-rn", "--exclude-dir=node_modules", "--exclude-dir=.git", query, target]);
        return textResult(grep.stdout || "(no matches)");
      }

      case "workspace_shell": {
        const cwd = typeof args.cwd === "string" ? resolveProjectPath(args.cwd) : REPO_ROOT;
        const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 60_000;
        const res = await runCmd(["zsh", "-lc", String(args.command)], { cwd, timeoutMs });
        return textResult(res, res.exitCode !== 0);
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
}

// ---------- stdio JSON-RPC 2.0 loop ----------

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleMessage(raw: string) {
  let req: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(raw);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }

  const { id, method, params = {} } = req;
  if (id === undefined && method?.startsWith("notifications/")) return;

  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;

    case "ping":
      send({ jsonrpc: "2.0", id: id ?? null, result: {} });
      return;

    case "tools/list":
      send({ jsonrpc: "2.0", id: id ?? null, result: { tools: TOOLS } });
      return;

    case "tools/call": {
      const name = String(params.name ?? "");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const result = await callTool(name, args);
      send({ jsonrpc: "2.0", id: id ?? null, result });
      return;
    }

    default:
      send({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) {
      handleMessage(line).catch((err) => console.error("[mcp]", err));
    }
  }
});
