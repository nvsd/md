// Public read-only Streamable HTTP MCP server for zack.md (/mcp).
// Exposes only public site data: published notes/skills/rules, live aggregated
// GitHub stats from the Stats Durable Object, live visit counts from the Visits
// Durable Object, and approved public session cards from WORK KV.

import type { StatsSummary } from "./stats";

export interface PublicMcpContext {
  origin: string;
  fetchAsset: (path: string) => Promise<Response>;
  getStats: () => Promise<StatsSummary>;
  getVisits: () => Promise<Record<string, number>>;
  getApprovedWork: () => Promise<Record<string, unknown>[]>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ListedFile {
  title: string;
  path: string;
  date: string;
  updated: string;
  labels?: string[];
  backlinks?: { title: string; path: string }[];
}

interface ListedFolder {
  name: string;
  about: string;
  files: ListedFile[];
}

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "zack-md", version: "1.0.0" };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-session-id, mcp-protocol-version",
};

const TOOLS = [
  {
    name: "list_files",
    description:
      "List every published folder and file on zack.md (notes, agent rules, skills) with titles, dates, labels, and backlinks.",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Optional folder name filter (e.g. startups, product, agents, skills)." },
        label: { type: "string", description: "Optional label value filter." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "read_file",
    description: "Read the raw Markdown contents of a published file on zack.md by its path (from list_files).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path, e.g. startups/posthog-first-1000-users.md" },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "search_files",
    description: "Search across all published Markdown files on zack.md for a keyword or phrase.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive text to search for." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_stats",
    description:
      "Get live aggregated lifetime and yearly GitHub stats (commits, merged pull requests, filtered lines added/removed, projects, languages) from the Stats SQLite Durable Object.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_visits",
    description: "Get live page visit counts from the Visits SQLite Durable Object, optionally filtered by path or folder.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional file path or folder prefix (e.g. startups/ or startups/posthog-first-1000-users.md)." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_work",
    description: "List approved public work/session cards from zack.md, optionally filtered by skill, language, or month (YYYY-MM).",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string", description: "Filter by skill tag (case-insensitive)." },
        language: { type: "string", description: "Filter by programming language (case-insensitive)." },
        month: { type: "string", description: "Filter by month prefix, e.g. 2026-12." },
        limit: { type: "integer", description: "Maximum number of cards to return (default 50)." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

async function loadManifest(ctx: PublicMcpContext): Promise<ListedFolder[]> {
  const res = await ctx.fetchAsset("/files.json");
  if (!res.ok) return [];
  return (await res.json()) as ListedFolder[];
}

function ok(id: string | number | null | undefined, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS },
  });
}

function err(id: string | number | null | undefined, code: number, message: string, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS },
  });
}

function textResult(data: unknown, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name: string, args: Record<string, unknown>, ctx: PublicMcpContext) {
  switch (name) {
    case "list_files": {
      const folders = await loadManifest(ctx);
      const folderFilter = typeof args.folder === "string" ? args.folder.replace(/^\/+|\/+$/g, "") : "";
      const labelFilter = typeof args.label === "string" ? args.label.toLowerCase() : "";
      let out = folderFilter ? folders.filter((f) => f.name === folderFilter) : folders;
      if (labelFilter) {
        out = out
          .map((f) => ({
            ...f,
            files: f.files.filter((file) => (file.labels ?? []).some((l) => l.toLowerCase() === labelFilter)),
          }))
          .filter((f) => f.files.length > 0);
      }
      return textResult(out);
    }

    case "read_file": {
      const path = String(args.path ?? "").replace(/^\/+/, "");
      const folders = await loadManifest(ctx);
      const known = folders.some((f) => f.files.some((file) => file.path === path));
      if (!known) return textResult(`No published file at ${path}. Call list_files to see available paths.`, true);
      const res = await ctx.fetchAsset(`/${path}`);
      if (!res.ok) return textResult(`Failed to read ${path} (${res.status}).`, true);
      return textResult(await res.text());
    }

    case "search_files": {
      const query = String(args.query ?? "").trim().toLowerCase();
      if (!query) return textResult("Provide a non-empty query string.", true);
      const folders = await loadManifest(ctx);
      const all = folders.flatMap((f) => f.files);
      const matches: { path: string; title: string; snippets: string[] }[] = [];
      for (const file of all) {
        const res = await ctx.fetchAsset(`/${file.path}`);
        if (!res.ok) continue;
        const text = await res.text();
        const lines = text.split("\n");
        const hits: string[] = [];
        for (const line of lines) {
          if (line.toLowerCase().includes(query)) {
            hits.push(line.trim().slice(0, 200));
            if (hits.length >= 3) break;
          }
        }
        if (hits.length || file.title.toLowerCase().includes(query)) {
          matches.push({ path: file.path, title: file.title, snippets: hits });
        }
      }
      return textResult(matches);
    }

    case "get_stats": {
      const summary = await ctx.getStats();
      // Fall back to static stats.json if the Durable Object ledger hasn't been backfilled yet.
      if (summary.coverage.prs === 0 && summary.coverage.directCommits === 0) {
        const res = await ctx.fetchAsset("/stats.json");
        if (res.ok) return textResult(await res.json());
      }
      return textResult(summary);
    }

    case "get_visits": {
      const counts = await ctx.getVisits();
      const filter = typeof args.path === "string" ? args.path.replace(/^\/+/, "") : "";
      if (!filter) {
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        return textResult({ total, counts });
      }
      if (filter.endsWith("/")) {
        const matched = Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith(filter)));
        const total = Object.values(matched).reduce((a, b) => a + b, 0);
        return textResult({ folder: filter, total, counts: matched });
      }
      return textResult({ path: filter, visits: counts[filter] ?? 0 });
    }

    case "list_work": {
      let cards = await ctx.getApprovedWork();
      const skill = typeof args.skill === "string" ? args.skill.toLowerCase() : "";
      const language = typeof args.language === "string" ? args.language.toLowerCase() : "";
      const month = typeof args.month === "string" ? args.month : "";
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
      if (skill) {
        cards = cards.filter((c) => Array.isArray(c.skills) && c.skills.some((s) => String(s).toLowerCase() === skill));
      }
      if (language) {
        cards = cards.filter(
          (c) => Array.isArray(c.languages) && c.languages.some((l) => String(l).toLowerCase() === language),
        );
      }
      if (month) {
        cards = cards.filter((c) => typeof c.date === "string" && c.date.startsWith(month));
      }
      return textResult({ total: cards.length, cards: cards.slice(0, limit) });
    }

    default:
      return textResult(`Unknown tool: ${name}`, true);
  }
}

export async function handlePublicMcp(req: Request, ctx: PublicMcpContext): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method === "DELETE") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST, DELETE, OPTIONS", ...CORS_HEADERS } });
  }

  let body: JsonRpcRequest;
  try {
    body = (await req.json()) as JsonRpcRequest;
  } catch {
    return err(null, -32700, "Parse error", 400);
  }

  const { id, method, params = {} } = body;

  // Notifications have no id and expect 202 Accepted with no body.
  if (id === undefined && method?.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, { tools: TOOLS });

    case "tools/call": {
      const name = String(params.name ?? "");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      return ok(id, await callTool(name, args, ctx));
    }

    case "resources/list": {
      const folders = await loadManifest(ctx);
      const resources = [
        { uri: "zack://stats", name: "GitHub Stats", mimeType: "application/json", description: "Live aggregated GitHub stats." },
        { uri: "zack://visits", name: "Page Visits", mimeType: "application/json", description: "Live visit counts per file." },
        { uri: "zack://files", name: "Files Manifest", mimeType: "application/json", description: "All published folders and files." },
        { uri: "zack://work", name: "Approved Work Cards", mimeType: "application/json", description: "Approved public work session cards." },
        ...folders.flatMap((f) =>
          f.files.map((file) => ({
            uri: `zack://file/${file.path}`,
            name: file.title,
            mimeType: "text/markdown",
            description: `${f.name}/ · ${file.date}`,
          })),
        ),
      ];
      return ok(id, { resources });
    }

    case "resources/read": {
      const uri = String(params.uri ?? "");
      if (uri === "zack://stats") {
        const res = await callTool("get_stats", {}, ctx);
        return ok(id, { contents: [{ uri, mimeType: "application/json", text: res.content[0]!.text }] });
      }
      if (uri === "zack://visits") {
        const res = await callTool("get_visits", {}, ctx);
        return ok(id, { contents: [{ uri, mimeType: "application/json", text: res.content[0]!.text }] });
      }
      if (uri === "zack://files") {
        const res = await callTool("list_files", {}, ctx);
        return ok(id, { contents: [{ uri, mimeType: "application/json", text: res.content[0]!.text }] });
      }
      if (uri === "zack://work") {
        const res = await callTool("list_work", { limit: 200 }, ctx);
        return ok(id, { contents: [{ uri, mimeType: "application/json", text: res.content[0]!.text }] });
      }
      if (uri.startsWith("zack://file/")) {
        const path = uri.slice("zack://file/".length);
        const res = await callTool("read_file", { path }, ctx);
        if (res.isError) return err(id, -32002, res.content[0]!.text);
        return ok(id, { contents: [{ uri, mimeType: "text/markdown", text: res.content[0]!.text }] });
      }
      return err(id, -32002, `Unknown resource URI: ${uri}`);
    }

    default:
      return err(id, -32601, `Method not found: ${method}`);
  }
}
