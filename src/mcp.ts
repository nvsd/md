// Stateless JSON-RPC 2.0 MCP endpoint.
import { searchDocs, type SearchDoc } from "./search";
import { normFolder, type ListedFolder, type SiteConfig } from "./shared";

type McpEnv = { ASSETS: Fetcher; WORK?: KVNamespace };
type RpcId = string | number | null;
type JsonRpcRequest = { jsonrpc?: unknown; id?: RpcId; method?: unknown; params?: Record<string, unknown> };
type ToolProp = { type: "string"; description: string };
type ToolHandler = (id: RpcId, args: Record<string, unknown>, env: McpEnv, origin: string, site: SiteConfig) => Promise<Response>;

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_VERSIONS = new Set(["2025-03-26", "2025-06-18", "2024-11-05"]);
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id",
};

const tool = (
  name: string, description: string, properties: Record<string, ToolProp> = {}, required?: string[], untrusted = false,
) => ({
  name,
  description,
  inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
  annotations: untrusted ? { readOnlyHint: true, untrustedContentHint: true } : { readOnlyHint: true },
});

function buildTools(env: McpEnv, site: SiteConfig) {
  const list = [
    tool(
      "list_files",
      `Lists every folder on ${site.host} and the files in it, newest first. Each file has a title, a path to pass to read_file, created and updated dates, and labels.`,
      { folder: { type: "string", description: "Only this folder, like notes. Leave out for all." } },
    ),
    tool(
      "read_file",
      `Returns a file from ${site.host} as raw Markdown, front matter included. Take the path from list_files.`,
      { path: { type: "string", description: "Path like notes/example.md" } },
      ["path"], true,
    ),
    tool(
      "search_notes",
      `Searches notes on ${site.host} by keyword and returns ranked matches with short snippets.`,
      {
        query: { type: "string", description: "Keywords to look for." },
        folder: { type: "string", description: "Optional folder to search inside, like notes or agents." },
      },
      ["query"], true,
    ),
  ];
  if (site.hasStats) {
    list.push(tool("get_stats", "Returns lifetime GitHub totals: commits, lines added and removed, projects, and pull requests opened, merged, and reviewed, by year."));
  }
  if (env.WORK) {
    list.push(tool(
      "get_worklog",
      `Queries approved worklog cards showing what ${site.name} has been building, with computed metrics (counts by project, kind, month, and tech stack) plus matching card metadata.`,
      {
        query: { type: "string", description: "Optional keywords to search across title, summary, built items, highlights, and stack." },
        project: { type: "string", description: "Optional project name filter (case-insensitive substring)." },
        kind: { type: "string", description: "Optional card kind filter (e.g. feature, fix, refactor, infra)." },
        tech: { type: "string", description: "Optional language, library, tool, or skill filter." },
        since: { type: "string", description: "Optional start date (YYYY-MM-DD, inclusive)." },
        until: { type: "string", description: "Optional end date (YYYY-MM-DD, inclusive)." },
        limit: { type: "string", description: "Optional max number of cards to return (metrics still cover all matches)." },
      },
    ));
  }
  return list;
}

type WorkCard = {
  id: string; date: string; updated?: string; project: string; title: string; summary: string;
  kind: string; built: string[]; libraries: string[]; tools: string[]; skills: string[];
  languages: string[]; highlights: string[];
};

function countBy(items: string[]): Record<string, number> {
  const m = new Map<string, number>();
  for (const x of items) if (x) m.set(x, (m.get(x) ?? 0) + 1);
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function queryWorklog(all: WorkCard[], args: Record<string, unknown>) {
  const q = typeof args.query === "string" ? args.query.trim().slice(0, 200).toLowerCase() : "";
  const project = typeof args.project === "string" ? args.project.trim().toLowerCase() : "";
  const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
  const tech = typeof args.tech === "string" ? args.tech.trim().toLowerCase() : "";
  const since = typeof args.since === "string" ? args.since.trim() : "";
  const until = typeof args.until === "string" ? args.until.trim() : "";
  const rawLimit = typeof args.limit === "number" ? args.limit : Number(args.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;

  const terms = q ? q.split(/\s+/).filter(Boolean).slice(0, 16) : [];
  const matched = all.filter((c) => {
    if (project && !c.project.toLowerCase().includes(project)) return false;
    if (kind && c.kind.toLowerCase() !== kind) return false;
    if (since && c.date < since) return false;
    if (until && c.date > until) return false;
    const stack = [...c.languages, ...c.libraries, ...c.tools, ...c.skills];
    if (tech && !stack.some((s) => s.toLowerCase().includes(tech))) return false;
    if (terms.length) {
      const hay = [c.title, c.summary, c.project, c.kind, ...c.built, ...c.highlights, ...stack].join(" ").toLowerCase();
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const dates = matched.map((c) => c.date).filter(Boolean).sort();
  return {
    metrics: {
      totalCards: all.length,
      matchedCards: matched.length,
      dateRange: dates.length ? { earliest: dates[0], latest: dates[dates.length - 1] } : null,
      byProject: countBy(matched.map((c) => c.project)),
      byKind: countBy(matched.map((c) => c.kind)),
      byMonth: countBy(matched.map((c) => c.date.slice(0, 7))),
      topLanguages: countBy(matched.flatMap((c) => c.languages)),
      topLibraries: countBy(matched.flatMap((c) => c.libraries)),
      topTools: countBy(matched.flatMap((c) => c.tools)),
      topSkills: countBy(matched.flatMap((c) => c.skills)),
    },
    cards: matched.slice(0, limit),
  };
}

function buildPrompts(site: SiteConfig) {
  if (!site.hasVoice) return [];
  return [{
    name: "write-in-voice",
    description: `Writing rules from ${site.host}: plain language, casual tone, outcomes, and evidence without jargon.`,
    arguments: [],
  }];
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const rpcResult = (id: RpcId, result: unknown) => jsonResponse({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string, status = 200) =>
  jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, status);
const toolText = (text: string, isError = false) =>
  isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };

async function loadFiles(env: McpEnv, origin: string): Promise<ListedFolder[]> {
  const res = await env.ASSETS.fetch(new Request(`${origin}/files.json`));
  return res.ok ? ((await res.json()) as ListedFolder[]) : [];
}

async function readKnownFile(
  env: McpEnv, origin: string, rawPath: string,
): Promise<{ text: string } | { missing: string } | { status: number; path: string }> {
  const wanted = rawPath.replace(/^\/+/, "");
  const folders = await loadFiles(env, origin);
  if (!folders.some((f) => f.files.some((file) => file.path === wanted))) return { missing: wanted };
  const res = await env.ASSETS.fetch(new Request(`${origin}/${wanted}`));
  return res.ok ? { text: await res.text() } : { status: res.status, path: wanted };
}

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  async list_files(id, args, env, origin) {
    const folders = await loadFiles(env, origin);
    const folder = typeof args.folder === "string" ? normFolder(args.folder) : "";
    return rpcResult(id, toolText(JSON.stringify(folder ? folders.filter((f) => f.name === folder) : folders, null, 2)));
  },
  async read_file(id, args, env, origin) {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) return rpcError(id, -32602, "Missing required argument: path.");
    const file = await readKnownFile(env, origin, rawPath);
    if ("missing" in file) return rpcResult(id, toolText(`No file at ${file.missing}. Call list_files to see available paths.`, true));
    if ("status" in file) return rpcResult(id, toolText(`Couldn't read ${file.path} (${file.status}).`, true));
    return rpcResult(id, toolText(file.text));
  },
  async search_notes(id, args, env, origin) {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
    if (!query) return rpcError(id, -32602, "Missing required argument: query.");
    const folder = typeof args.folder === "string" ? args.folder : undefined;
    const res = await env.ASSETS.fetch(new Request(`${origin}/search.json`));
    if (!res.ok) return rpcResult(id, toolText("The search index isn't available yet.", true));
    return rpcResult(id, toolText(JSON.stringify(searchDocs((await res.json()) as SearchDoc[], query, folder), null, 2)));
  },
  async get_stats(id, _args, env, origin, site) {
    if (!site.hasStats) return rpcError(id, -32602, "Unknown tool: get_stats");
    const res = await env.ASSETS.fetch(new Request(`${origin}/stats.json`));
    if (!res.ok) return rpcResult(id, toolText("Stats haven't been counted yet.", true));
    return rpcResult(id, toolText(await res.text()));
  },
  async get_worklog(id, args, env) {
    if (!env.WORK) return rpcError(id, -32602, "Unknown tool: get_worklog");
    const all = ((await env.WORK.get("approved", "json")) as WorkCard[] | null) ?? [];
    return rpcResult(id, toolText(JSON.stringify(queryWorklog(all, args), null, 2)));
  },
};

async function handleToolCall(
  id: RpcId, params: Record<string, unknown> | undefined, env: McpEnv, origin: string, site: SiteConfig,
): Promise<Response> {
  const name = typeof params?.name === "string" ? params.name : "";
  if (!name) return rpcError(id, -32602, "Missing tool name.");
  const handler = Object.hasOwn(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : undefined;
  if (!handler) return rpcError(id, -32602, `Unknown tool: ${name}`);
  const args = params?.arguments && typeof params.arguments === "object"
    ? (params.arguments as Record<string, unknown>) : {};
  return handler(id, args, env, origin, site);
}

const MAX_MCP_BODY = 16_384;

export async function handleMcp(req: Request, env: McpEnv, url: URL, site: SiteConfig): Promise<Response> {
  const serverInfo = { name: site.host, version: "1.0.0" };
  const capabilities = site.hasVoice ? { tools: {}, resources: {}, prompts: {} } : { tools: {}, resources: {} };
  const tools = buildTools(env, site);
  const prompts = buildPrompts(site);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method === "GET") {
    return jsonResponse({
      ...serverInfo,
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      endpoint: `${url.origin}${url.pathname}`,
      serverCard: `${url.origin}/.well-known/mcp/server-card.json`,
      transport: "streamable-http",
      capabilities,
      tools: tools.map((t) => t.name),
      prompts: prompts.map((p) => p.name),
    });
  }
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...CORS_HEADERS, allow: "GET, POST, OPTIONS" } });
  }

  const declaredLen = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_MCP_BODY) {
    return rpcError(null, -32600, "Request body too large.", 413);
  }
  let body: JsonRpcRequest;
  try {
    const raw = await req.text();
    if (raw.length > MAX_MCP_BODY) return rpcError(null, -32600, "Request body too large.", 413);
    body = JSON.parse(raw) as JsonRpcRequest;
  } catch {
    return rpcError(null, -32700, "Parse error: request body must be valid JSON.", 400);
  }
  if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcError(null, -32600, "Invalid JSON-RPC 2.0 request.", 400);
  }

  const { method, params } = body;
  const hasId = body.id !== undefined;
  const id = hasId ? (body.id ?? null) : null;
  if (method === "notifications/initialized" || (!hasId && method.startsWith("notifications/"))) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  switch (method) {
    case "initialize": {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, { protocolVersion, serverInfo, capabilities });
    }
    case "ping": return rpcResult(id, {});
    case "tools/list": return rpcResult(id, { tools });
    case "tools/call": return handleToolCall(id, params, env, url.origin, site);
    case "resources/list": {
      const folders = await loadFiles(env, url.origin);
      const resources = folders.flatMap((folder) =>
        folder.files.map((file) => ({
          uri: `md://${file.path}`, name: file.title, description: folder.about, mimeType: "text/markdown",
        })),
      );
      if (env.WORK) {
        resources.push({
          uri: "md://worklog",
          name: "Worklog",
          description: `Approved worklog cards and metrics for ${site.name}.`,
          mimeType: "application/json",
        });
      }
      return rpcResult(id, { resources });
    }
    case "resources/read": {
      const uri = typeof params?.uri === "string" ? params.uri.trim() : "";
      if (uri === "md://worklog" && env.WORK) {
        const all = ((await env.WORK.get("approved", "json")) as WorkCard[] | null) ?? [];
        return rpcResult(id, {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(queryWorklog(all, {}), null, 2) }],
        });
      }
      if (!uri.startsWith("md://")) return rpcError(id, -32602, "Invalid resource URI. Expected md://<path>.");
      const file = await readKnownFile(env, url.origin, uri.slice("md://".length));
      if ("missing" in file) return rpcError(id, -32602, `No resource at ${uri}. Call resources/list for available URIs.`);
      if ("status" in file) return rpcError(id, -32602, `Couldn't read ${uri} (${file.status}).`);
      return rpcResult(id, { contents: [{ uri, mimeType: "text/markdown", text: file.text }] });
    }
    case "prompts/list": return rpcResult(id, { prompts });
    case "prompts/get": {
      const name = typeof params?.name === "string" ? params.name : "";
      if (!site.hasVoice || name !== "write-in-voice") return rpcError(id, -32602, `Unknown prompt: ${name || "(missing)"}`);
      const res = await env.ASSETS.fetch(new Request(`${url.origin}/agents/voice.md`));
      if (!res.ok) return rpcError(id, -32602, `Couldn't load voice rules (${res.status}).`);
      return rpcResult(id, {
        description: prompts[0].description,
        messages: [{ role: "user", content: { type: "text", text: `Follow these writing rules:\n\n${await res.text()}` } }],
      });
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
