// Site Worker. Static files come from public/; this handles:
//   /mcp            stateless remote MCP server (JSON-RPC 2.0 over HTTP)
//   /search         zero-JS keyword search (HTML, Markdown, or JSON)
//   /feed.xml       Atom feed for readers, HTML preview for browsers
//   /api/stats/*    live GitHub stats ledger (summary, cursor, ingest, webhook)
//   /api/admin/*    bearer-authenticated admin endpoints for local MCP
//   /review         pending session cards from the private worklog repo, with
//                   Approve and Reject (swipe deck). Behind Cloudflare Access;
//                   the Worker also verifies the Access token.
//   /work           public page of approved cards
//   *.md            rendered as HTML for browsers; raw for everyone else (or ?raw)
//   /visit          counts a visit to a note (sent by the page once it's seen)
//   pages           the homepage, folder and label pages come from public/ with
//                   their visit counts filled in on the way out (or terminal UI for curl)
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { DurableObject } from "cloudflare:workers";
import { parseKeywords, scanCard, scanCardDetailed } from "../aggregator/privacy";
import { renderMarkdown, wantsHtml, wantsMarkdown } from "./markdown";
import { handleMcp } from "./mcp";
import { findMovedOrSuggestion, searchDocs, type SearchDoc } from "./search";
import {
  acceptQuality, CONTENT_SIGNAL, crumbHere, crumbUp, esc, estimateTokens,
  type ListedFile, type ListedFolder, normFolder, renderPage, searchForm, SEP, tokenize,
} from "./shared";
import { SCRIPT, SITE } from "./site.gen";
import { Stats, type DirectCommitRecord, type IngestBatch, type PrRecord } from "./stats";
import { isTerminalClient, renderTerminalIndex } from "./terminal";

export { Stats };

interface Env {
  ASSETS: Fetcher;
  WORK?: KVNamespace;
  ACCESS_TEAM_DOMAIN?: string; // e.g. team.cloudflareaccess.com
  ACCESS_AUD?: string; // Application Audience tag of the Access app for /review
  GITHUB_TOKEN?: string; // fine-grained, read-only Contents on the worklog repo
  WORKLOG_REPO?: string; // e.g. owner/worklog
  GITHUB_API?: string; // default https://api.github.com (override for local testing)
  REVIEW_KEYWORDS?: string; // optional comma-separated keywords to flag as soft warnings on /review
  STATS_INGEST_SECRET?: string; // shared bearer token for /api/stats/* and /api/admin/*
  GITHUB_WEBHOOK_SECRET?: string; // HMAC-SHA256 secret for /api/stats/webhook
}

type WorkEnv = Env & { WORK: KVNamespace };
type ReviewEnv = WorkEnv & { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; GITHUB_TOKEN: string; WORKLOG_REPO: string };
const hasWork = (env: Env): env is WorkEnv => Boolean(env.WORK);
const hasReview = (env: Env): env is ReviewEnv =>
  Boolean(env.WORK && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD && env.GITHUB_TOKEN && env.WORKLOG_REPO);

type CardSource = {
  app?: string;
  surface?: string;
  models?: string[];
  started_at?: string;
  ended_at?: string;
  duration_seconds?: number;
  active_seconds?: number;
  turns?: number;
  tool_calls?: number;
  tokens?: { input?: number; output?: number; cache_read?: number; cache_write?: number; reasoning?: number };
};
type Card = {
  id: string; date: string; updated?: string; domain?: string; project?: string; title: string;
  takeaway?: string; problem?: string; result?: string; summary?: string;
  kind: string; built?: string[]; libraries?: string[]; tools?: string[]; skills: string[];
  languages?: string[]; highlights?: string[]; source?: CardSource;
};
type Decision = "approved" | "rejected";
type ResultItem = { href: string; title: string; date?: string; path: string; snippetHtml?: string };

const APPROVED_KEY = "approved"; // one JSON array of approved cards, newest first

// ---------- visits ----------
// One count per file, kept in a single SQLite-backed Durable Object. No
// cookies, no addresses, no visitor IDs: a path and a number, nothing else.

export class Visits extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (path TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  }

  add(path: string): void {
    this.ctx.storage.sql.exec("INSERT INTO visits (path, n) VALUES (?, 1) ON CONFLICT (path) DO UPDATE SET n = n + 1", path);
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ path: string; n: number }>("SELECT path, n FROM visits")) out[row.path] = row.n;
    return out;
  }

  query(sql: string, params: unknown[] = []): { rows: Record<string, unknown>[]; rowsRead: number; rowsWritten: number } {
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    const rows = cursor.toArray() as Record<string, unknown>[];
    return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
  }
}

type Exports = {
  Visits: DurableObjectNamespace<Visits>;
  Stats: DurableObjectNamespace<Stats>;
};
const visitsOf = (ctx: ExecutionContext) => (ctx as ExecutionContext & { exports: Exports }).exports.Visits.getByName("site");
const statsOf = (ctx: ExecutionContext) => (ctx as ExecutionContext & { exports: Exports }).exports.Stats.getByName("site");

async function loadVisits(ctx: ExecutionContext): Promise<Record<string, number> | undefined> {
  try {
    return await visitsOf(ctx).counts();
  } catch (err) {
    console.error("visit counts", err);
    return undefined;
  }
}

// The folders and files listed by `bun run index`.
async function loadFolders(env: Env, origin: string): Promise<ListedFolder[]> {
  try {
    const res = await env.ASSETS.fetch(new Request(origin + "/files.json"));
    return res.ok ? ((await res.json()) as ListedFolder[]) : [];
  } catch {
    return [];
  }
}

// The paths that can be counted: every file the site lists.
async function listed(env: Env, origin: string): Promise<Set<string>> {
  const folders = await loadFolders(env, origin);
  return new Set(folders.flatMap((f) => f.files.map((file) => file.path)));
}

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const MAX_VISIT_BODY = 256;

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Browser-only same-origin guard for state-changing POST endpoints (/review/* and /visit).
function isSameOrigin(req: Request, url: URL): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.headers.get("origin");
  return origin !== null && origin === url.origin;
}

async function countVisit(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!isSameOrigin(req, url)) return new Response(null, { status: 403 });
  const declaredLen = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_VISIT_BODY) return new Response(null, { status: 413 });
  const raw = await req.text();
  if (raw.length > MAX_VISIT_BODY) return new Response(null, { status: 413 });
  const path = safeDecode(raw.trim()).replace(/^\/+/, "");
  if (!(await listed(env, url.origin)).has(path)) return new Response(null, { status: 404 });
  ctx.waitUntil(visitsOf(ctx).add(path));
  return new Response(null, { status: 204 });
}

// Static pages carry empty <span data-visits="path"> cells. Fill them while
// the page streams out, so the numbers arrive with the page and never pop in.
// A key ending in / is a folder, and gets the sum of everything in it.
async function withVisits(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  // Ask without the browser's validators: a 304 would keep yesterday's counts on screen.
  const res = await env.ASSETS.fetch(new Request(url, { method: req.method, headers: { accept: req.headers.get("accept") ?? "*/*" } }));
  if (res.status === 404) return notFoundResponse(req, url, env);
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  const counts = await loadVisits(ctx);
  const out = new Response(res.body, res);
  out.headers.delete("etag");
  out.headers.set("cache-control", "no-cache");
  out.headers.set("content-signal", CONTENT_SIGNAL);
  out.headers.set("content-security-policy", CSP);
  out.headers.set("x-frame-options", "DENY");
  out.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("link", `</llms.txt>; rel="describedby"; type="text/markdown"`);
  out.headers.append("vary", "Accept, User-Agent");
  if (!counts) return out;
  const total = (key: string) => key.endsWith("/")
    ? Object.entries(counts).reduce((sum, [path, n]) => (path.startsWith(key) ? sum + n : sum), 0)
    : counts[key] ?? 0;
  return new HTMLRewriter()
    .on("[data-visits]", { element: (el) => { el.setInnerContent(total(el.getAttribute("data-visits") ?? "").toLocaleString("en-US")); } })
    .transform(out);
}

// ---------- responses ----------

type HtmlReplyOpts = { status?: number; cache?: string; vary?: string; headers?: Record<string, string> };
function htmlReply(req: Request, body: string, opts: HtmlReplyOpts = {}): Response {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": opts.cache ?? "no-store",
    "content-signal": CONTENT_SIGNAL,
    "content-security-policy": CSP,
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-content-type-options": "nosniff",
  });
  if (opts.vary) headers.set("vary", opts.vary);
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v);
  return new Response(req.method === "HEAD" ? null : body, { status: opts.status ?? 200, headers });
}

type MdReplyOpts = { status?: number; base?: Headers; contentType?: string; vary?: string; headers?: Record<string, string> };
function mdReply(req: Request, text: string, opts: MdReplyOpts = {}): Response {
  const headers = opts.base ? new Headers(opts.base) : new Headers();
  if (opts.base) {
    headers.delete("content-length");
    headers.delete("content-encoding");
  }
  headers.set("content-type", opts.contentType ?? "text/markdown; charset=utf-8");
  headers.set("x-markdown-tokens", String(estimateTokens(text)));
  headers.set("content-signal", CONTENT_SIGNAL);
  headers.set("x-content-type-options", "nosniff");
  if (opts.vary) headers.append("vary", opts.vary);
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v);
  return new Response(req.method === "HEAD" ? null : text, { status: opts.status ?? 200, headers });
}

function redirect(to: string): Response {
  return new Response(null, { status: 303, headers: { location: to } });
}

// ---------- public routes ----------

// Serve /llms.txt when an agent requests / with Accept: text/markdown.
async function llmsResponse(req: Request, url: URL, env: Env): Promise<Response> {
  const res = await env.ASSETS.fetch(new Request(url.origin + "/llms.txt"));
  return res.ok ? mdReply(req, await res.text(), { vary: "Accept, User-Agent" }) : res;
}

// Serve /feed.xml as Atom XML for feed readers, or a clean HTML preview for browsers.
async function feedResponse(req: Request, url: URL, env: Env): Promise<Response> {
  const accept = req.headers.get("accept") ?? "";
  if (wantsHtml(req, url) && acceptQuality(accept, "text/html") > acceptQuality(accept, "application/atom+xml")) {
    const res = await env.ASSETS.fetch(new Request(url.origin + "/feed.json"));
    const data = res.ok
      ? ((await res.json()) as { items?: { url: string; title: string; summary?: string; date_published?: string; date_modified?: string }[] })
      : { items: [] };
    const items = data.items ?? [];
    const list = items.length
      ? renderResultList(items.map((it) => {
          const rel = it.url.replace(/^https?:\/\/[^/]+/, "") || "/";
          return {
            href: rel,
            title: it.title,
            date: (it.date_published ?? it.date_modified ?? "").slice(0, 10),
            path: rel.replace(/^\/+/, ""),
            snippetHtml: it.summary ? esc(it.summary) : undefined,
          };
        }))
      : `<p class="search-empty">Nothing in the feed yet.</p>`;
    const body = `<h1 class="ftitle">feed.xml</h1>
<p class="lede">Copy <code>${SITE.origin}/feed.xml</code> into your feed reader. Feed readers get Atom XML at this same address.</p>
${list}`;
    const page = workerPage("Feed", body, {
      description: `Atom feed for ${SITE.host}.`,
      canonical: `${SITE.origin}/feed.xml`,
      crumbs: `${crumbUp("/", SITE.host)}${crumbHere("feed.xml")}`,
    });
    return htmlReply(req, page, { cache: "no-cache", vary: "Accept" });
  }
  const res = await env.ASSETS.fetch(new Request(url.origin + "/feed.xml"));
  if (!res.ok) return res;
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/atom+xml; charset=utf-8");
  headers.set("vary", "Accept");
  headers.set("content-signal", CONTENT_SIGNAL);
  return new Response(req.method === "HEAD" ? null : res.body, { status: res.status, headers });
}

// Zero-JS edge search across /search.json: returns JSON, Markdown, or HTML.
async function searchResponse(req: Request, url: URL, env: Env): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
  const folder = normFolder(url.searchParams.get("folder") ?? "").slice(0, 64);
  const res = await env.ASSETS.fetch(new Request(url.origin + "/search.json"));
  const docs = res.ok ? ((await res.json()) as SearchDoc[]) : [];
  const results = q ? searchDocs(docs, q, folder || undefined) : [];

  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  if (accept.includes("application/json") && !accept.includes("text/html")) {
    const body = JSON.stringify({ query: q, folder: folder || undefined, results });
    return new Response(req.method === "HEAD" ? null : body, {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "Accept" },
    });
  }

  if (wantsMarkdown(req)) {
    const lines = [q ? `# Search: ${q}${folder ? ` (${folder}/)` : ""}` : "# Search", ""];
    if (!q) {
      lines.push("Pass a query with `?q=your+terms` (and optional `&folder=name`).");
    } else if (!results.length) {
      lines.push(`No matches for "${q}"${folder ? ` in ${folder}/` : ""}.`);
    } else {
      lines.push(`${results.length} ${results.length === 1 ? "result" : "results"}:`, "");
      for (const hit of results) {
        const date = hit.updated || hit.date;
        lines.push(`- [${hit.title}](${SITE.origin}/${hit.path}) (\`${hit.path}\`${date ? `, ${date}` : ""})`);
        if (hit.snippet) lines.push(`  ${hit.snippet}`);
      }
    }
    return mdReply(req, lines.join("\n") + "\n", { vary: "Accept" });
  }

  const folderNote = folder
    ? `<p class="lede">Searching in ${esc(folder)}/. <a href="/search${q ? `?q=${encodeURIComponent(q)}` : ""}">Search everywhere</a></p>`
    : "";
  const list = !q
    ? `<p class="search-empty">Type a few words to search notes, agent rules, and skills.</p>`
    : !results.length
      ? `<p class="search-empty">Nothing matched "${esc(q)}"${folder ? ` in ${esc(folder)}/` : ""}. Try shorter or different words.</p>`
      : renderResultList(results.map((hit) => ({
          href: `/${hit.path}`,
          title: hit.title,
          date: hit.updated || hit.date,
          path: hit.path,
          snippetHtml: hit.snippet ? highlightSnippet(hit.snippet, q) : undefined,
        })));
  const body = `<h1 class="ftitle">search</h1>\n${folderNote}${searchForm({ query: q, folder, host: SITE.host })}\n${list}`;
  const page = workerPage(q ? `Search: ${q}` : "Search", body, {
    noindex: true,
    canonical: `${SITE.origin}/search`,
    crumbs: `${crumbUp("/", SITE.host)}${crumbHere("search")}`,
  });
  return htmlReply(req, page, { vary: "Accept" });
}

// Terminal-native index for curl, HTTPie, and Wget on / and /<folder>/.
async function terminalIndexResponse(req: Request, url: URL, env: Env, ctx: ExecutionContext, folder?: string): Promise<Response | null> {
  const folders = await loadFolders(env, url.origin);
  if (folder && !folders.some((f) => f.name === folder)) return null;
  const counts = (await loadVisits(ctx)) ?? {};
  const color = !url.searchParams.has("plain") && !req.headers.has("no-color");
  const text = renderTerminalIndex(folders, counts, { origin: url.origin, folder, color, site: SITE });
  return new Response(req.method === "HEAD" ? null : text, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache", vary: "Accept, User-Agent", "content-signal": CONTENT_SIGNAL },
  });
}

// Smart slug-matching 404: 301 for uniquely moved files, otherwise 404 with a close suggestion.
async function notFoundResponse(req: Request, url: URL, env: Env): Promise<Response> {
  const folders = await loadFolders(env, url.origin);
  const paths = folders.flatMap((f) => f.files.map((file) => file.path));
  const match = findMovedOrSuggestion(paths, url.pathname);
  if (match.redirect) return new Response(null, { status: 301, headers: { location: match.redirect + url.search } });
  if (isTerminalClient(req) || !wantsHtml(req, url)) {
    const text = match.suggestion ? `Not found. Did you mean ${match.suggestion}?\n` : "Not found.\n";
    return new Response(req.method === "HEAD" ? null : text, {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", vary: "Accept, User-Agent" },
    });
  }
  const lede = match.suggestion
    ? `<p class="lede">Nothing lives at <code>${esc(url.pathname)}</code>. Did you mean <a href="${esc(match.suggestion)}">${esc(match.suggestion)}</a>?</p>`
    : `<p class="lede">Nothing lives at <code>${esc(url.pathname)}</code>. Try searching below, or head <a href="/">back to the start</a>.</p>`;
  const page = workerPage("Not found", `<h1 class="ftitle">Not found</h1>\n${lede}\n${searchForm({ host: SITE.host })}`, {
    noindex: true,
    canonical: `${SITE.origin}${url.pathname}`,
    crumbs: `${crumbUp("/", SITE.host)}${crumbHere("404")}`,
  });
  return htmlReply(req, page, { status: 404, vary: "Accept, User-Agent" });
}

// Serve skill files under /.well-known/(agent-skills|skills)/<name>/<file> from /skills/<name>/<file>.
async function wellKnownSkill(req: Request, url: URL, env: Env, rel: string): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(rel); } catch { return new Response("Bad request", { status: 400 }); }
  if (decoded.includes("\\") || !/^[a-z0-9-]+\/.+$/.test(decoded) || decoded.split("/").includes("..")) {
    return new Response("Not found", { status: 404 });
  }
  const target = new URL(`/skills/${decoded}`, url.origin);
  if (!target.pathname.startsWith("/skills/")) return new Response("Not found", { status: 404 });
  const res = await env.ASSETS.fetch(new Request(target));
  if (!res.ok) return res;
  if (decoded.endsWith(".md")) return mdReply(req, await res.text(), { headers: { "access-control-allow-origin": "*" } });
  return new Response(req.method === "HEAD" ? null : res.body, {
    headers: {
      "access-control-allow-origin": "*",
      "content-signal": CONTENT_SIGNAL,
      "x-content-type-options": "nosniff",
      "content-type": res.headers.get("content-type") ?? "application/octet-stream",
    },
  });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const isRead = req.method === "GET" || req.method === "HEAD";
    try {
      if (path === "/mcp") {
        return handleMcp(req, env, url, SITE, {
          getStats: () => statsOf(ctx).summary(),
          getVisits: () => visitsOf(ctx).counts(),
        });
      }
      if (path === "/visit") return countVisit(req, env, ctx, url);
      if (path === "/api/stats/summary") return statsSummary(req, ctx);
      if (path === "/api/stats/cursor") return statsCursor(req, env, ctx);
      if (path === "/api/stats/ingest") return statsIngest(req, env, ctx, url);
      if (path === "/api/stats/webhook") return statsWebhook(req, env, ctx);
      if (path.startsWith("/api/admin/")) return adminApi(path, req, env, ctx, url);
      if (path === "/work" && hasWork(env)) return htmlReply(req, await workPage(env));
      if ((path === "/review" || path.startsWith("/review/")) && hasReview(env)) {
        if (!(await accessVerified(req, env))) return new Response("Forbidden", { status: 403 });
        if (req.method === "POST") {
          if (!isSameOrigin(req, url)) return new Response("Forbidden", { status: 403 });
          return decide(path, url, req, env);
        }
        return htmlReply(req, await reviewPage(env, url.searchParams.get("msg")));
      }
      if (isRead) {
        if (path === "/feed.xml") return feedResponse(req, url, env);
        if (path === "/search") return searchResponse(req, url, env);
        const skillMatch = path.match(/^\/\.well-known\/(?:agent-skills|skills)\/(.+)$/);
        if (skillMatch && skillMatch[1] !== "index.json") return wellKnownSkill(req, url, env, skillMatch[1]);
        if (path === "/" && wantsMarkdown(req)) return llmsResponse(req, url, env);
        if (isTerminalClient(req)) {
          const seg = path === "/" ? "" : path.slice(1);
          if (!seg.includes("/")) {
            const term = await terminalIndexResponse(req, url, env, ctx, seg || undefined);
            if (term) return term;
          }
        }
      }
      if (path.endsWith(".md")) return markdownPage(req, url, env);
      if (isRead) return withVisits(req, env, ctx, url);
      return env.ASSETS.fetch(req);
    } catch (err) {
      console.error(err);
      if (url.searchParams.has("json") || (req.headers.get("accept")?.includes("application/json") ?? false)) {
        return Response.json({ ok: false, msg: err instanceof Error ? err.message : "Server error" }, { status: 500 });
      }
      return htmlReply(req, layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`, true), { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

// ---------- stats ledger ----------

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ bb[i]!;
  return diff === 0;
}

function bearerAuthorized(req: Request, secret?: string): Response | null {
  if (!secret) return Response.json({ ok: false, msg: "STATS_INGEST_SECRET is not configured" }, { status: 503 });
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ") || !constantTimeEqual(auth.slice(7), secret)) {
    return Response.json({ ok: false, msg: "Unauthorized" }, { status: 401 });
  }
  return null;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyGithubSignature(body: string, signature: string | null, secret: string): Promise<boolean> {
  if (!signature?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return constantTimeEqual(signature, expected);
}

async function statsSummary(req: Request, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const summary = await statsOf(ctx).summary();
  return Response.json(summary, { headers: { "cache-control": "public, max-age=60" } });
}

async function statsCursor(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
  const denied = bearerAuthorized(req, env.STATS_INGEST_SECRET);
  if (denied) return denied;
  return Response.json(await statsOf(ctx).cursor(), { headers: { "cache-control": "no-store" } });
}

async function statsIngest(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const denied = bearerAuthorized(req, env.STATS_INGEST_SECRET);
  if (denied) return denied;
  const batch = (await req.json()) as IngestBatch;
  const stub = statsOf(ctx);
  const result = await stub.ingest(batch);
  if (url.searchParams.has("summary")) {
    return Response.json({ ok: true, ...result, summary: await stub.summary() }, { headers: { "cache-control": "no-store" } });
  }
  return Response.json({ ok: true, ...result }, { headers: { "cache-control": "no-store" } });
}

async function statsWebhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!env.GITHUB_WEBHOOK_SECRET) {
    return Response.json({ ok: false, msg: "GITHUB_WEBHOOK_SECRET is not configured" }, { status: 503 });
  }
  const raw = await req.text();
  if (!(await verifyGithubSignature(raw, req.headers.get("x-hub-signature-256"), env.GITHUB_WEBHOOK_SECRET))) {
    return Response.json({ ok: false, msg: "Invalid signature" }, { status: 401 });
  }

  const event = req.headers.get("x-github-event") ?? "";
  if (event === "ping") return Response.json({ ok: true, event: "ping" });

  const ownerLogin = (env.WORKLOG_REPO ?? "").split("/")[0]?.toLowerCase() ?? "";
  if (!ownerLogin) return Response.json({ ok: false, msg: "WORKLOG_REPO is not configured" }, { status: 503 });
  const payload = JSON.parse(raw) as Record<string, any>;
  const repoFull: string | undefined = payload.repository?.full_name;
  if (!repoFull) return Response.json({ ok: true, ignored: true });
  const repoHash = (await sha256Hex(repoFull.toLowerCase())).slice(0, 16);
  const language: string | null = payload.repository?.language ?? null;

  if (event === "pull_request" && payload.action === "closed" && payload.pull_request?.merged) {
    const pr = payload.pull_request;
    if (String(pr.user?.login ?? "").toLowerCase() !== ownerLogin) {
      return Response.json({ ok: true, ignored: "other-author" });
    }
    const record: PrRecord = {
      id: String(pr.node_id || `${repoHash}#${pr.number}`),
      repoHash,
      mergedAt: String(pr.merged_at || new Date().toISOString()),
      commits: Number(pr.commits) || 1,
      additions: Number(pr.additions) || 0,
      deletions: Number(pr.deletions) || 0,
      language,
      source: "webhook",
    };
    const result = await statsOf(ctx).ingest({ prs: [record] });
    return Response.json({ ok: true, event, ...result });
  }

  if (event === "push" && Array.isArray(payload.commits)) {
    if (payload.repository?.fork) {
      return Response.json({ ok: true, ignored: "fork" });
    }
    const defaultBranch = payload.repository?.default_branch;
    if (defaultBranch && payload.ref !== `refs/heads/${defaultBranch}`) {
      return Response.json({ ok: true, ignored: "non-default-branch" });
    }
    if (payload.commits.some((c: any) => /^Merge pull request #\d+/.test(String(c?.message ?? "")))) {
      return Response.json({ ok: true, ignored: "pr-merge-push" });
    }
    const commits: DirectCommitRecord[] = [];
    for (const c of payload.commits) {
      if (!c?.id || c.distinct === false) continue;
      if (String(c.author?.username ?? "").toLowerCase() !== ownerLogin) continue;
      const msg = String(c.message ?? "");
      if (/^Merge (pull request #\d+|branch )/.test(msg) || /\(#\d+\)\s*$/.test(msg.split("\n")[0] ?? "")) continue;
      commits.push({
        sha: String(c.id),
        repoHash,
        committedAt: String(c.timestamp || new Date().toISOString()),
        additions: 0,
        deletions: 0,
        language,
        source: "webhook",
      });
    }
    if (!commits.length) return Response.json({ ok: true, ignored: "no-matching-commits" });
    const result = await statsOf(ctx).ingest({ commits });
    return Response.json({ ok: true, event, ...result });
  }

  return Response.json({ ok: true, ignored: event });
}

// ---------- admin API (bearer-authenticated for local MCP) ----------

async function adminApi(path: string, req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const denied = bearerAuthorized(req, env.STATS_INGEST_SECRET);
  if (denied) return denied;

  if (path === "/api/admin/sql") {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const { target, sql, params } = (await req.json()) as { target?: string; sql?: string; params?: unknown[] };
    if (!sql || (target !== "stats" && target !== "visits")) {
      return Response.json({ ok: false, msg: "Provide target ('stats' | 'visits') and sql" }, { status: 400 });
    }
    const stub = target === "stats" ? statsOf(ctx) : visitsOf(ctx);
    const result = await stub.query(sql, Array.isArray(params) ? params : []);
    return Response.json({ ok: true, target, ...result }, { headers: { "cache-control": "no-store" } });
  }

  if (!hasWork(env)) {
    return Response.json({ ok: false, msg: "WORK KV is not configured" }, { status: 503 });
  }

  if (path === "/api/admin/kv") {
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const prefix = url.searchParams.get("prefix") ?? undefined;
    const keys: { name: string; metadata?: unknown }[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.WORK.list({ prefix, cursor });
      for (const k of page.keys) keys.push({ name: k.name, metadata: k.metadata });
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return Response.json({ ok: true, count: keys.length, keys }, { headers: { "cache-control": "no-store" } });
  }

  if (path === "/api/admin/kv/get") {
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const key = url.searchParams.get("key");
    if (!key) return Response.json({ ok: false, msg: "Missing key" }, { status: 400 });
    const { value, metadata } = await env.WORK.getWithMetadata(key, "text");
    return Response.json({ ok: true, key, value, metadata }, { headers: { "cache-control": "no-store" } });
  }

  if (path === "/api/admin/kv/put") {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const { key, value, metadata } = (await req.json()) as { key?: string; value?: unknown; metadata?: Record<string, unknown> };
    if (!key || value === undefined) return Response.json({ ok: false, msg: "Missing key or value" }, { status: 400 });
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    await env.WORK.put(key, raw, metadata ? { metadata } : undefined);
    return Response.json({ ok: true, key }, { headers: { "cache-control": "no-store" } });
  }

  if (path === "/api/admin/kv/delete") {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const { key } = (await req.json()) as { key?: string };
    if (!key) return Response.json({ ok: false, msg: "Missing key" }, { status: 400 });
    await env.WORK.delete(key);
    return Response.json({ ok: true, key }, { headers: { "cache-control": "no-store" } });
  }

  if (path === "/api/admin/review") {
    if (!hasReview(env)) return Response.json({ ok: false, msg: "Review is not configured" }, { status: 503 });
    if (req.method === "GET") {
      const [paths, done, live] = await Promise.all([cardPaths(env), decisions(env), approved(env)]);
      const pendingEntries = [...paths].filter(([id]) => !done.has(id));
      const pending = await Promise.all(
        pendingEntries.map(async ([id, ref]) => {
          const card = await readCard(env, ref.path, ref.sha);
          return { id, path: ref.path, sha: ref.sha, privacyHits: scanCard(card), card };
        }),
      );
      pending.sort((a, b) => b.card.date.localeCompare(a.card.date));
      const rejected = [...done].filter(([, d]) => d === "rejected").map(([id]) => id);
      return Response.json({ ok: true, pending, approved: live, rejected }, { headers: { "cache-control": "no-store" } });
    }
    if (req.method === "POST") {
      const { id, action } = (await req.json()) as { id?: string; action?: string };
      if (!id || !["approve", "reject", "undo"].includes(action ?? "")) {
        return Response.json({ ok: false, msg: "Provide id and action ('approve' | 'reject' | 'undo')" }, { status: 400 });
      }
      const fakeUrl = new URL(`${url.origin}/review/${id}/${action}?json=1`);
      const fakeReq = new Request(fakeUrl, { method: "POST", headers: { accept: "application/json" } });
      return decide(`/review/${id}/${action}`, fakeUrl, fakeReq, env);
    }
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  }

  return Response.json({ ok: false, msg: "Not found" }, { status: 404 });
}

// ---------- auth: Cloudflare Access ----------
// Access sits in front of /review and adds a signed JWT to each request.
// Verifying it here means a misconfigured or removed Access app fails closed.

type Jwk = JsonWebKey & { kid: string };
let certs: { at: number; keys: Jwk[] } | undefined;
let lastForceRefresh = 0;

function b64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function accessKeys(team: string, refresh = false): Promise<Jwk[]> {
  const now = Date.now();
  if (!refresh && certs && now - certs.at < 3600_000) return certs.keys;
  if (refresh && certs && now - lastForceRefresh < 60_000) return certs.keys;
  if (refresh) lastForceRefresh = now;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: ${res.status}`);
  certs = { at: now, keys: ((await res.json()) as { keys: Jwk[] }).keys };
  return certs.keys;
}

async function accessVerified(req: Request, env: Env): Promise<boolean> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const [h, p, sig] = token.split(".");
  if (!h || !p || !sig) return false;
  let header: { kid?: string; alg?: string }, claims: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number };
  let sigBytes: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
    sigBytes = b64url(sig);
  } catch {
    return false;
  }
  if (header.alg !== "RS256") return false;
  const jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid)
    ?? (await accessKeys(env.ACCESS_TEAM_DOMAIN, true)).find((k) => k.kid === header.kid);
  if (!jwk) return false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return false;
  } catch {
    return false;
  }
  const now = Date.now() / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return aud.includes(env.ACCESS_AUD) && claims.iss === `https://${env.ACCESS_TEAM_DOMAIN}` &&
    typeof claims.exp === "number" && claims.exp > now && (claims.nbf ?? 0) <= now + 60;
}

// ---------- private repo & review ----------

function gh(env: ReviewEnv, path: string, accept = "application/vnd.github+json"): Promise<Response> {
  return fetch(`${env.GITHUB_API ?? "https://api.github.com"}/repos/${env.WORKLOG_REPO}${path}`, {
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept, "user-agent": `${SITE.host}-review`, "x-github-api-version": "2022-11-28" },
  });
}

type CardRef = { path: string; sha: string };

async function cardPaths(env: ReviewEnv): Promise<Map<string, CardRef>> {
  const res = await gh(env, "/git/trees/main?recursive=1");
  if (res.status === 404 || res.status === 409) return new Map(); // missing or empty repo
  if (!res.ok) throw new Error(`GitHub tree: ${res.status}`);
  const { tree } = (await res.json()) as { tree: { path: string; type: string; sha: string }[] };
  const out = new Map<string, CardRef>();
  for (const t of tree) {
    const m = t.type === "blob" && t.path.match(/^cards\/\d{4}-\d{2}-\d{2}\/([0-9a-f]{12})\.json$/);
    if (m) out.set(m[1], { path: t.path, sha: t.sha });
  }
  return out;
}

async function readCard(env: ReviewEnv, path: string, sha?: string): Promise<Card> {
  const cache = typeof caches !== "undefined" ? caches.default : undefined;
  const cacheKey = sha && /^[0-9a-f]{40}$/.test(sha) ? new Request(`https://card-cache.internal/${sha}`) : undefined;
  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) return (await hit.json()) as Card;
  }
  const res = await gh(env, `/contents/${path}?ref=main`, "application/vnd.github.raw+json");
  if (!res.ok) throw new Error(`GitHub file: ${res.status}`);
  const text = await res.text();
  if (cache && cacheKey) {
    await cache.put(cacheKey, new Response(text, {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=31536000, immutable" },
    }));
  }
  return JSON.parse(text) as Card;
}

async function decisions(env: WorkEnv): Promise<Map<string, Decision>> {
  const out = new Map<string, Decision>();
  let cursor: string | undefined;
  do {
    const page = await env.WORK.list<{ d: Decision }>({ prefix: "d:", cursor });
    for (const k of page.keys) out.set(k.name.slice(2), k.metadata?.d ?? "rejected");
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

const approved = (env: WorkEnv): Promise<Card[]> => env.WORK.get<Card[]>(APPROVED_KEY, "json").then((v) => v ?? []);

async function decide(path: string, url: URL, req: Request, env: ReviewEnv): Promise<Response> {
  const m = path.match(/^\/review\/([0-9a-f]{12})\/(approve|reject|undo)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const [, id, action] = m;
  const wantsJson = url.searchParams.has("json") || (req.headers.get("accept")?.includes("application/json") ?? false);
  const done = (msg: string, status = 200) => wantsJson
    ? new Response(JSON.stringify({ ok: status < 400, id, action, msg }), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      })
    : redirect(`/review?msg=${encodeURIComponent(msg)}`);
  let list = await approved(env);

  if (action === "undo") {
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list.filter((c) => c.id !== id)));
    await env.WORK.delete(`d:${id}`);
    return done("Moved back to pending");
  }

  if (action === "approve") {
    const ref = (await cardPaths(env)).get(id);
    if (!ref) return done("Card not found", 404);
    const card = await readCard(env, ref.path, ref.sha);
    const { blocks } = scanCardDetailed(card);
    if (blocks.length) return done(`Not approved, looks private: ${blocks[0]}`, 400);
    list = [card, ...list.filter((c) => c.id !== id)].sort((a, b) => b.date.localeCompare(a.date));
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list));
  }
  await env.WORK.put(`d:${id}`, "", { metadata: { d: action === "approve" ? "approved" : "rejected" } });
  return done(action === "approve" ? "Approved" : "Rejected");
}

async function reviewPage(env: ReviewEnv, msg: string | null): Promise<string> {
  const [paths, done, live] = await Promise.all([cardPaths(env), decisions(env), approved(env)]);
  const pending = [...paths].filter(([id]) => !done.has(id));
  const cards = (await Promise.all(pending.map(([, ref]) => readCard(env, ref.path, ref.sha)))).sort((a, b) => b.date.localeCompare(a.date));
  const keywords = parseKeywords(env.REVIEW_KEYWORDS);

  const pendingHtml = cards.length
    ? `<div class="deck">\n${cards.map((c) => {
        const { blocks, warnings } = scanCardDetailed(c, keywords);
        return `<article class="card" data-id="${c.id}" data-blocked="${blocks.length ? "1" : "0"}">
  <span class="stamp yes" aria-hidden="true">Approve</span>
  <span class="stamp no" aria-hidden="true">Reject</span>
  ${cardBody(c, true)}
  ${blocks.length ? `<p class="warn">Looks private: ${esc(blocks.join("; "))}</p>` : ""}
  ${warnings.length ? `<p class="heads-up">Heads up: ${esc(warnings.join("; "))}</p>` : ""}
  <div class="actions">
    <form method="post" action="/review/${c.id}/reject"><button class="secondary">← Reject</button></form>
    <form method="post" action="/review/${c.id}/approve"><button ${blocks.length ? "disabled" : ""}>Approve →</button></form>
  </div>
</article>`;
      }).join("\n")}\n</div>
<p class="muted deck-hint">Swipe right to approve, left to reject (or ← / →, z to undo).</p>`
    : `<p class="muted">Nothing waiting.</p>`;

  const rejected = [...done].filter(([, d]) => d === "rejected").map(([id]) => id);
  const decidedHtml = [
    ...live.map((c) => ({ id: c.id, label: `${c.date} · ${c.title}`, state: "approved" })),
    ...rejected.map((id) => ({ id, label: id, state: "rejected" })),
  ]
    .map((d) => `<li><span class="muted">${d.state}</span> ${esc(d.label)} <form method="post" action="/review/${d.id}/undo" class="inline"><button class="link">undo</button></form></li>`)
    .join("");

  return layout("Review", `
<p class="muted"><a href="/work">Public page</a> · <a href="/cdn-cgi/access/logout">Sign out</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<h2>Pending (<span data-pending-count>${cards.length}</span>)</h2>
${pendingHtml}
${decidedHtml ? `<details><summary>Decided (${live.length + rejected.length})</summary><ul class="plain">${decidedHtml}</ul></details>` : ""}`, true);
}

async function workPage(env: WorkEnv): Promise<string> {
  const cards = await approved(env);
  if (!cards.length) return layout("Work", `<p class="muted">Nothing here yet.</p>`);

  const count = (key: "libraries" | "tools" | "skills" | "languages") => {
    const m = new Map<string, number>();
    for (const c of cards) for (const x of c[key] ?? []) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const stack = (["skills", "languages", "libraries", "tools"] as const)
    .map((k) => {
      const items = count(k);
      return items.length ? `<p><strong>${k}</strong> ${items.map(([n, c]) => `<span class="chip">${esc(n)}${c > 1 ? ` ×${c}` : ""}</span>`).join(" ")}</p>` : "";
    })
    .join("");

  const byMonth = new Map<string, Card[]>();
  for (const c of cards) {
    const m = c.date.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), c]);
  }
  const timeline = [...byMonth].map(([m, cs]) => `<h2>${monthName(m)}</h2>\n${cs.map((c) => `<article class="card">${cardBody(c, false)}</article>`).join("\n")}`).join("\n");

  return layout("Work", `<p class="muted">Things ${esc(SITE.name)} has been building, exploring, and learning across AI sessions.</p>
<section class="stack">${stack}</section>
${timeline}`);
}

// ---------- markdown ----------

async function markdownPage(req: Request, url: URL, env: Env): Promise<Response> {
  const rendered = wantsHtml(req, url);
  // For HTML, fetch the file without the browser's If-None-Match / If-Modified-Since:
  // those validate the raw file, and a 304 would keep a cached plain-text copy on screen.
  const res = await env.ASSETS.fetch(rendered ? new Request(url.origin + url.pathname) : req);
  if (!res.ok) {
    if (res.status === 404 && (req.method === "GET" || req.method === "HEAD")) return notFoundResponse(req, url, env);
    const out = new Response(res.body, res);
    out.headers.append("vary", "Accept");
    return out;
  }
  const raw = await res.text();
  if (!rendered) {
    // Clients asking for text/markdown get text/markdown; browsers clicking ?raw get text/plain so it renders inline.
    return mdReply(req, raw, {
      status: res.status,
      base: res.headers,
      contentType: wantsMarkdown(req) ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      vary: "Accept",
    });
  }
  const page = renderMarkdown(raw, url.pathname, SITE.host);
  const body = `<article class="prose">${page.html}</article>
${await backlinks(env, url)}<p class="raw"><a href="${esc(url.pathname)}?raw">View as markdown</a></p>`;
  const html = workerPage(page.title, body, {
    description: page.description,
    canonical: `${SITE.origin}${url.pathname}`,
    crumbs: crumb(url.pathname),
    mainClass: "note",
    alternateMd: `${url.pathname}?raw`,
  });
  return htmlReply(req, html, {
    cache: "no-cache",
    vary: "Accept",
    headers: { "x-rendered": "markdown", link: `<${url.pathname}?raw>; rel="alternate"; type="text/markdown"` },
  });
}

// "Linked from": the other files that link here, as listed in files.json by `bun run index`.
async function backlinks(env: Env, url: URL): Promise<string> {
  const path = safeDecode(url.pathname).replace(/^\/+/, "");
  const file: ListedFile | undefined = (await loadFolders(env, url.origin)).flatMap((f) => f.files).find((f) => f.path === path);
  const links = file?.backlinks ?? [];
  if (!links.length) return "";
  return `<nav class="backlinks" aria-label="Linked from"><h2>Linked from</h2><ul>${
    links.map((l) => `<li><a href="/${esc(l.path)}">${esc(l.title)}</a></li>`).join("")
  }</ul></nav>\n`;
}

// host / folder / file.md, each part a link but the last.
function crumb(path: string): string {
  const parts = safeDecode(path).split("/").filter(Boolean);
  const file = parts.pop() ?? "";
  // A skill's file sits one folder deeper, and that folder has no page of its own.
  const [folder, ...rest] = parts;
  return `${crumbUp("/", SITE.host)}${folder ? crumbUp(`/${folder}/`, folder) : ""}${
    rest.map((p) => `${esc(p)}${SEP}`).join("")
  }${crumbHere(file)}`;
}

// ---------- html ----------

function renderResultList(items: ResultItem[]): string {
  return `<ul class="results">${items.map((it) =>
    `<li><a class="result" href="${esc(it.href)}"><div class="result-head"><span class="result-title">${esc(it.title)}</span>${
      it.date ? `<span class="result-meta">${esc(it.date)}</span>` : ""
    }</div><span class="result-path">${esc(it.path)}</span>${
      it.snippetHtml ? `<p class="result-snippet">${it.snippetHtml}</p>` : ""
    }</a></li>`,
  ).join("")}</ul>`;
}

function highlightSnippet(snippet: string, query: string): string {
  const terms = [...new Set(tokenize(query.slice(0, 200)).filter((t) => t.length >= 2))]
    .slice(0, 16)
    .sort((a, b) => b.length - a.length);
  if (!terms.length) return esc(snippet);
  const re = new RegExp(`(${terms.join("|")})`, "gi");
  return snippet.split(re).map((part, i) => (i % 2 === 1 ? `<mark>${esc(part)}</mark>` : esc(part))).join("");
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function sourceLine(s?: CardSource): string {
  if (!s) return "";
  const parts: string[] = [];
  if (s.models?.length) parts.push(s.models.join(", "));
  const secs = s.active_seconds ?? s.duration_seconds;
  if (secs !== undefined) parts.push(`${formatDuration(secs)}${s.active_seconds !== undefined ? " active" : ""}`);
  if (s.turns) parts.push(`${s.turns} ${s.turns === 1 ? "turn" : "turns"}`);
  if (s.tokens) {
    const total = (s.tokens.input ?? 0) + (s.tokens.output ?? 0) + (s.tokens.cache_read ?? 0) + (s.tokens.cache_write ?? 0);
    if (total > 0) parts.push(`${formatTokens(total)} tokens`);
  }
  return parts.length ? `<p class="muted">${esc(parts.join(" · "))}</p>` : "";
}

function cardBody(c: Card, showBacking = false): string {
  const list = (xs?: string[]) => (xs?.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  const header = [c.date, c.domain, c.project, c.kind, c.source?.app].filter(Boolean).map((x) => esc(x!)).join(" · ");
  const lead = c.takeaway
    ? `<p>${esc(c.takeaway)}</p>`
    : c.problem || c.result
      ? `${c.problem ? `<p><strong>Problem</strong> ${esc(c.problem)}</p>` : ""}
  ${c.result ? `<p><strong>Result</strong> ${esc(c.result)}</p>` : ""}`
      : c.summary ? `<p>${esc(c.summary)}</p>` : "";
  const skillChips = c.skills?.length
    ? `<p>${c.skills.map((x) => `<span class="chip">${esc(x)}</span>`).join(" ")}</p>`
    : "";
  let backing = "";
  if (showBacking) {
    const techChips = [...(c.languages ?? []), ...(c.libraries ?? []), ...(c.tools ?? [])].map((x) => `<span class="chip">${esc(x)}</span>`).join(" ");
    const parts = [
      c.problem ? `<p><strong>Problem</strong> ${esc(c.problem)}</p>` : "",
      c.result ? `<p><strong>Result</strong> ${esc(c.result)}</p>` : "",
      c.summary ? `<p>${esc(c.summary)}</p>` : "",
      list(c.built),
      c.highlights?.length ? `<p class="muted">Highlights</p>${list(c.highlights)}` : "",
      techChips ? `<p>${techChips}</p>` : "",
    ].filter(Boolean);
    if (parts.length) {
      backing = `<details><summary class="muted">Backing details</summary>
    ${parts.join("\n    ")}
  </details>`;
    }
  }
  return `<p class="muted">${header}</p>
  <h3>${esc(c.title)}</h3>
  ${lead}
  ${skillChips}
  ${sourceLine(c.source)}
  ${backing}`;
}

function workerPage(
  title: string,
  body: string,
  opts: { description?: string; canonical: string; crumbs: string; mainClass?: string; noindex?: boolean; alternateMd?: string },
): string {
  return renderPage({ ...opts, site: SITE, title: `${title} · ${SITE.name}`, body, script: SCRIPT });
}

function layout(title: string, body: string, noindex = false): string {
  const slug = title.toLowerCase();
  return workerPage(title, `<h1>${esc(title)}</h1>\n${body}`, {
    noindex,
    description: `What ${SITE.name} has been building.`,
    canonical: `${SITE.origin}/${slug === "error" ? "" : slug}`,
    crumbs: `${crumbUp("/", SITE.host)}${crumbHere(slug, true)}`,
    mainClass: "plainpage",
  });
}

function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
