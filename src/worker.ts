// Site Worker. Static files come from public/; this handles:
//   /mcp      stateless remote MCP server (JSON-RPC 2.0 over HTTP)
//   /search   zero-JS keyword search (HTML, Markdown, or JSON)
//   /feed.xml Atom feed for readers, HTML preview for browsers
//   /review   pending session cards from the private worklog repo, with
//             Approve and Reject (a bare-bones pull request). Behind
//             Cloudflare Access; the Worker also verifies the Access token.
//   /work     public page of approved cards
//   *.md      rendered as HTML for browsers; raw for everyone else (or ?raw)
//   /visit    counts a visit to a note (sent by the page once it's seen)
//   pages     the homepage, folder and label pages come from public/ with
//             their visit counts filled in on the way out (or terminal UI for curl)
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { DurableObject } from "cloudflare:workers";
import { parseKeywords, scanCardDetailed } from "../aggregator/privacy";
import { renderMarkdown, wantsHtml, wantsMarkdown } from "./markdown";
import { handleMcp } from "./mcp";
import { findMovedOrSuggestion, searchDocs, type SearchDoc } from "./search";
import {
  acceptQuality, CONTENT_SIGNAL, crumbHere, crumbUp, esc, estimateTokens,
  type ListedFile, type ListedFolder, normFolder, renderPage, searchForm, SEP, tokenize,
} from "./shared";
import { SCRIPT, SITE } from "./site.gen";
import { isTerminalClient, renderTerminalIndex } from "./terminal";

interface Env {
  ASSETS: Fetcher;
  WORK?: KVNamespace;
  ACCESS_TEAM_DOMAIN?: string; // e.g. team.cloudflareaccess.com
  ACCESS_AUD?: string; // Application Audience tag of the Access app for /review
  GITHUB_TOKEN?: string; // fine-grained, read-only Contents on the worklog repo
  WORKLOG_REPO?: string; // e.g. owner/worklog
  GITHUB_API?: string; // default https://api.github.com (override for local testing)
  REVIEW_KEYWORDS?: string; // optional comma-separated keywords to flag as soft warnings on /review
}

type WorkEnv = Env & { WORK: KVNamespace };
type ReviewEnv = WorkEnv & { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; GITHUB_TOKEN: string; WORKLOG_REPO: string };
const hasWork = (env: Env): env is WorkEnv => Boolean(env.WORK);
const hasReview = (env: Env): env is ReviewEnv =>
  Boolean(env.WORK && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD && env.GITHUB_TOKEN && env.WORKLOG_REPO);

type Card = {
  id: string; date: string; updated?: string; project: string; title: string; summary: string;
  kind: string; built: string[]; libraries: string[]; tools: string[]; skills: string[];
  languages: string[]; highlights: string[];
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
}

type Exports = { Visits: DurableObjectNamespace<Visits> };
const visitsOf = (ctx: ExecutionContext) => (ctx as ExecutionContext & { exports: Exports }).exports.Visits.getByName("site");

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
      if (path === "/mcp") return handleMcp(req, env, url, SITE);
      if (path === "/visit") return countVisit(req, env, ctx, url);
      if (path === "/work" && hasWork(env)) return htmlReply(req, await workPage(env));
      if ((path === "/review" || path.startsWith("/review/")) && hasReview(env)) {
        if (!(await accessVerified(req, env))) return new Response("Forbidden", { status: 403 });
        if (req.method === "POST") {
          if (!isSameOrigin(req, url)) return new Response("Forbidden", { status: 403 });
          return decide(path, req, env);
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
      return htmlReply(req, layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`, true), { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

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

async function cardPaths(env: ReviewEnv): Promise<Map<string, string>> {
  const res = await gh(env, "/git/trees/main?recursive=1");
  if (res.status === 404 || res.status === 409) return new Map(); // missing or empty repo
  if (!res.ok) throw new Error(`GitHub tree: ${res.status}`);
  const { tree } = (await res.json()) as { tree: { path: string; type: string }[] };
  const out = new Map<string, string>();
  for (const t of tree) {
    const m = t.type === "blob" && t.path.match(/^cards\/\d{4}-\d{2}-\d{2}\/([0-9a-f]{12})\.json$/);
    if (m) out.set(m[1], t.path);
  }
  return out;
}

async function readCard(env: ReviewEnv, path: string): Promise<Card> {
  const res = await gh(env, `/contents/${path}?ref=main`, "application/vnd.github.raw+json");
  if (!res.ok) throw new Error(`GitHub file: ${res.status}`);
  return (await res.json()) as Card;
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

async function decide(path: string, req: Request, env: ReviewEnv): Promise<Response> {
  const m = path.match(/^\/review\/([0-9a-f]{12})\/(approve|reject|undo)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const [, id, action] = m;
  const wantsJson = (req.headers.get("accept") ?? "").includes("application/json");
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
    const p = (await cardPaths(env)).get(id);
    if (!p) return done("Card not found", 404);
    const card = await readCard(env, p);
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
  const cards = (await Promise.all(pending.map(([, p]) => readCard(env, p)))).sort((a, b) => b.date.localeCompare(a.date));
  const keywords = parseKeywords(env.REVIEW_KEYWORDS);

  const pendingHtml = cards.length
    ? `<div class="deck">\n${cards.map((c) => {
        const { blocks, warnings } = scanCardDetailed(c, keywords);
        return `<article class="card" data-id="${c.id}" data-blocked="${blocks.length ? "1" : "0"}">
  <span class="stamp yes" aria-hidden="true">Approve</span>
  <span class="stamp no" aria-hidden="true">Reject</span>
  ${cardBody(c)}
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
    for (const c of cards) for (const x of c[key]) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const stack = (["languages", "libraries", "tools", "skills"] as const)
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
  const timeline = [...byMonth].map(([m, cs]) => `<h2>${monthName(m)}</h2>\n${cs.map((c) => `<article class="card">${cardBody(c)}</article>`).join("\n")}`).join("\n");

  return layout("Work", `<p class="muted">What ${esc(SITE.name)} has been building.</p>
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

function cardBody(c: Card): string {
  const chips = [...c.languages, ...c.libraries, ...c.tools].map((x) => `<span class="chip">${esc(x)}</span>`).join(" ");
  const list = (xs: string[]) => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  return `<p class="muted">${esc(c.date)} · ${esc(c.project)} · ${esc(c.kind)}</p>
  <h3>${esc(c.title)}</h3>
  <p>${esc(c.summary)}</p>
  ${list(c.built)}
  ${c.highlights.length ? `<p class="muted">Highlights</p>${list(c.highlights)}` : ""}
  ${c.skills.length ? `<p class="muted">Skills: ${c.skills.map(esc).join(", ")}</p>` : ""}
  <p>${chips}</p>`;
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
