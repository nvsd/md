// Site Worker. Static files come from public/; this handles:
//   /mcp            stateless remote MCP server (JSON-RPC 2.0 over HTTP)
//   /search         zero-JS keyword search (HTML, Markdown, or JSON)
//   /feed.xml       Atom feed for readers, HTML preview for browsers
//   /api/timeline   the homepage timeline as JSON, for filtering without a reload
//   /api/stats/*    live GitHub stats ledger (summary, cursor, ingest, webhook)
//   /api/admin/*    bearer-authenticated admin endpoints for local MCP
//   /review         pending session cards from the private worklog repo, with
//                   Approve and Reject (swipe deck). Behind Cloudflare Access;
//                   the Worker also verifies the Access token.
//   /build-log      public page of approved cards (/work redirects here)
//   *.md            rendered as HTML for browsers; raw for everyone else (or ?raw)
//   /visit          counts a visit to a note (sent by the page once it's seen)
//   pages           the homepage, folder and label pages come from public/ with
//                   their visit counts filled in on the way out (or terminal UI for curl)
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { DurableObject } from "cloudflare:workers";
import { parseKeywords, scanCard, scanCardDetailed } from "../aggregator/privacy";
import {
  activityChartsHtml, activityStripHtml, audienceSplitHtml, languageBarsHtml, relativeTime,
  renderStatsTerminal, weeklyToPoints, yearlyToPoints,
} from "./charts";
import { renderMarkdown, wantsHtml, wantsMarkdown } from "./markdown";
import { handleMcp } from "./mcp";
import { findMovedOrSuggestion, searchDocs, type SearchDoc } from "./search";
import {
  acceptQuality, CONTENT_SIGNAL, crumbHere, crumbUp, esc, estimateTokens,
  type ListedFile, type ListedFolder, normFolder, renderPage, searchForm, SEP, splitFrontMatter, tokenize,
} from "./shared";
import { SCRIPT, SHOTS, SITE, STYLE } from "./site.gen";
import {
  Stats, type DirectCommitRecord, type IngestBatch, type PresenceState,
  type PrRecord, type StatsDashboard, type StatsSummary,
} from "./stats";
import { isTerminalClient, renderTerminalIndex } from "./terminal";
import { buildTimeline, type Commit, firstOpen, type Timeline, timelineHtml, windowHtml } from "./timeline";

export { Stats };

interface Env {
  ASSETS: Fetcher;
  WORK?: KVNamespace;
  MEDIA?: R2Bucket;
  ACCESS_TEAM_DOMAIN?: string; // e.g. team.cloudflareaccess.com
  ACCESS_AUD?: string; // Application Audience tag of the Access app for /review
  GITHUB_TOKEN?: string; // fine-grained, read-only Contents on the worklog repo
  WORKLOG_REPO?: string; // e.g. owner/worklog
  GITHUB_API?: string; // default https://api.github.com (override for local testing)
  REVIEW_KEYWORDS?: string; // optional comma-separated keywords to flag as soft warnings on /review
  STATS_INGEST_SECRET?: string; // shared bearer token for /api/stats/*, /api/presence, and /api/admin/*
  GITHUB_WEBHOOK_SECRET?: string; // HMAC-SHA256 secret for /api/stats/webhook
}

type WorkEnv = Env & { WORK: KVNamespace };
type RepoEnv = Env & { GITHUB_TOKEN: string; WORKLOG_REPO: string };
type ReviewEnv = WorkEnv & RepoEnv & { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string };
const hasWork = (env: Env): env is WorkEnv => Boolean(env.WORK);
const hasRepo = (env: Env): env is RepoEnv => Boolean(env.GITHUB_TOKEN && env.WORKLOG_REPO);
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
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS agent_visits (path TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  }

  add(path: string): void {
    this.ctx.storage.sql.exec("INSERT INTO visits (path, n) VALUES (?, 1) ON CONFLICT (path) DO UPDATE SET n = n + 1", path);
  }

  addAgent(path: string): void {
    this.ctx.storage.sql.exec("INSERT INTO agent_visits (path, n) VALUES (?, 1) ON CONFLICT (path) DO UPDATE SET n = n + 1", path);
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ path: string; n: number }>("SELECT path, n FROM visits")) out[row.path] = row.n;
    return out;
  }

  agentCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ path: string; n: number }>("SELECT path, n FROM agent_visits")) out[row.path] = row.n;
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

// Isolate-level caches: files.json and rendered markdown are immutable per deploy,
// and visits/stats/cards use short SWR caches so page loads stay near-instant.
const VISITS_TTL_MS = 15_000;
const DASHBOARD_TTL_MS = 20_000;
const CARDS_TTL_MS = 60_000;

let visitsCache: { at: number; counts: Record<string, number> } | undefined;
let visitsInflight: Promise<Record<string, number> | undefined> | undefined;
let agentVisitsCache: { at: number; counts: Record<string, number> } | undefined;
let agentVisitsInflight: Promise<Record<string, number> | undefined> | undefined;
let dashboardCache: { at: number; data: StatsDashboard } | undefined;
let dashboardInflight: Promise<StatsDashboard | undefined> | undefined;
let publicCardsCache: { at: number; cards: Card[] } | undefined;
let publicCardsInflight: Promise<Card[]> | undefined;
let foldersCache: ListedFolder[] | undefined;
let listedCache: Set<string> | undefined;
const markdownCache = new Map<string, string>();

async function fetchVisitsFresh(ctx: ExecutionContext): Promise<Record<string, number> | undefined> {
  if (visitsInflight) return visitsInflight;
  visitsInflight = visitsOf(ctx).counts()
    .then((counts) => { visitsCache = { at: Date.now(), counts }; return counts; })
    .catch((err) => { console.error("visit counts", err); return visitsCache?.counts; })
    .finally(() => { visitsInflight = undefined; });
  return visitsInflight;
}

async function loadVisits(ctx: ExecutionContext): Promise<Record<string, number> | undefined> {
  if (visitsCache) {
    if (Date.now() - visitsCache.at > VISITS_TTL_MS) ctx.waitUntil(fetchVisitsFresh(ctx));
    return visitsCache.counts;
  }
  return fetchVisitsFresh(ctx);
}

async function fetchAgentVisitsFresh(ctx: ExecutionContext): Promise<Record<string, number> | undefined> {
  if (agentVisitsInflight) return agentVisitsInflight;
  agentVisitsInflight = visitsOf(ctx).agentCounts()
    .then((counts) => { agentVisitsCache = { at: Date.now(), counts }; return counts; })
    .catch((err) => { console.error("agent visit counts", err); return agentVisitsCache?.counts; })
    .finally(() => { agentVisitsInflight = undefined; });
  return agentVisitsInflight;
}

async function loadAgentVisits(ctx: ExecutionContext): Promise<Record<string, number>> {
  if (agentVisitsCache) {
    if (Date.now() - agentVisitsCache.at > VISITS_TTL_MS) ctx.waitUntil(fetchAgentVisitsFresh(ctx));
    return agentVisitsCache.counts;
  }
  return (await fetchAgentVisitsFresh(ctx)) ?? {};
}

function recordAgentRead(ctx: ExecutionContext, rawPath: string): void {
  const path = safeDecode(rawPath.trim()).replace(/^\/+/, "");
  if (!path) return;
  if (agentVisitsCache) agentVisitsCache.counts[path] = (agentVisitsCache.counts[path] ?? 0) + 1;
  ctx.waitUntil(visitsOf(ctx).addAgent(path));
}

async function fetchDashboardFresh(env: Env, ctx: ExecutionContext, origin: string): Promise<StatsDashboard | undefined> {
  if (dashboardInflight) return dashboardInflight;
  dashboardInflight = (async () => {
    try {
      const live = await statsOf(ctx).dashboard(26);
      if (live.summary.coverage.prs > 0 || live.summary.coverage.directCommits > 0) {
        dashboardCache = { at: Date.now(), data: live };
        return live;
      }
    } catch (err) {
      console.error("stats dashboard", err);
    }
    try {
      const res = await env.ASSETS.fetch(new Request(origin + "/stats.json"));
      if (res.ok) {
        const summary = (await res.json()) as StatsSummary;
        const fallback: StatsDashboard = {
          summary,
          weekly: [],
          hourly: [],
          presence: { online: false, status: "offline", activity: null, lastShippedAt: summary.cursor, lastLanguage: summary.languages[0]?.name ?? null, until: null },
        };
        dashboardCache = { at: Date.now(), data: fallback };
        return fallback;
      }
    } catch {}
    return dashboardCache?.data;
  })().finally(() => { dashboardInflight = undefined; });
  return dashboardInflight;
}

async function loadDashboard(env: Env, ctx: ExecutionContext, origin: string): Promise<StatsDashboard | undefined> {
  if (dashboardCache) {
    if (Date.now() - dashboardCache.at > DASHBOARD_TTL_MS) ctx.waitUntil(fetchDashboardFresh(env, ctx, origin));
    return dashboardCache.data;
  }
  return fetchDashboardFresh(env, ctx, origin);
}

// The folders and files listed by `bun run index` (static per deploy).
async function loadFolders(env: Env, origin: string): Promise<ListedFolder[]> {
  if (foldersCache) return foldersCache;
  try {
    const res = await env.ASSETS.fetch(new Request(origin + "/files.json"));
    if (!res.ok) return [];
    foldersCache = (await res.json()) as ListedFolder[];
    return foldersCache;
  } catch {
    return [];
  }
}

// The paths that can be counted: every file the site lists.
async function listed(env: Env, origin: string): Promise<Set<string>> {
  if (listedCache) return listedCache;
  const folders = await loadFolders(env, origin);
  if (!folders.length) return new Set();
  listedCache = new Set(folders.flatMap((f) => f.files.map((file) => file.path)));
  return listedCache;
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
  if (visitsCache) {
    visitsCache.counts[path] = (visitsCache.counts[path] ?? 0) + 1;
  }
  ctx.waitUntil(visitsOf(ctx).add(path));
  return new Response(null, { status: 204 });
}

async function visitsApi(req: Request, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const [counts, agentCounts] = await Promise.all([
    loadVisits(ctx).then((v) => v ?? {}),
    loadAgentVisits(ctx),
  ]);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const agentTotal = Object.values(agentCounts).reduce((a, b) => a + b, 0);
  return Response.json({ total, counts, agentTotal, agentCounts }, {
    headers: {
      "cache-control": "public, max-age=5, stale-while-revalidate=30",
      "access-control-allow-origin": "*",
    },
  });
}

async function presenceApi(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method === "GET" || req.method === "HEAD") {
    const data = await loadDashboard(env, ctx, new URL(req.url).origin);
    const p: PresenceState = data?.presence ?? { online: false, status: "offline", activity: null, lastShippedAt: null, lastLanguage: null, until: null };
    return Response.json(p, {
      headers: { "cache-control": "public, max-age=15, stale-while-revalidate=30", "access-control-allow-origin": "*" },
    });
  }
  if (req.method === "POST") {
    const denied = bearerAuthorized(req, env.STATS_INGEST_SECRET);
    if (denied) return denied;
    const body = (await req.json().catch(() => ({}))) as { status?: string; activity?: string; ttlSeconds?: number };
    const updated = await statsOf(ctx).setPresence(body);
    dashboardCache = undefined;
    return Response.json({ ok: true, presence: updated }, { headers: { "cache-control": "no-store" } });
  }
  return new Response(null, { status: 405, headers: { allow: "GET, HEAD, POST" } });
}

function presenceHtml(p?: PresenceState, short = false): string {
  if (!p) return "";
  if (p.online) {
    const label = p.activity ? `Online · ${p.activity}` : p.lastLanguage ? `Online · ${p.lastLanguage}` : "Online now";
    return `<span class="pulse on" aria-hidden="true"></span>${esc(label)}`;
  }
  const ago = relativeTime(p.lastShippedAt);
  if (!ago) return "";
  return `<span class="pulse" aria-hidden="true"></span>Shipped ${esc(ago)}${p.lastLanguage && !short ? ` · ${esc(p.lastLanguage)}` : ""}`;
}

function liveStatsHtml(s?: StatsSummary): string {
  if (!s) return "";
  const fmt = (v: number) => v.toLocaleString("en-US");
  return `<li><b>${fmt(s.totals.commits)}</b> commits</li><li><b>${fmt(s.pullRequests.totals.merged)}</b> pull requests merged</li><li class="diff"><span class="add" title="lines added">+${fmt(s.totals.additions)}</span> <span class="del" title="lines removed">−${fmt(s.totals.deletions)}</span></li>`;
}

// ---------- the homepage timeline ----------

const COMMITS_KEY = "commits_v1";
const COMMITS_TTL_MS = 600_000;
type CommitsBlob = { at: number; commits: Commit[] };
let commitsCache: CommitsBlob | undefined;
let commitsInflight: Promise<Commit[]> | undefined;

type GitHubCommit = {
  sha: string; parents: unknown[]; author: { type?: string } | null;
  commit: { message: string; committer: { date: string } };
};
const COMMIT_PAGES = 2;

// The newest commits people and agents made on a public repository named in site.md, without merges or bots.
async function repoCommits(env: Env, repo: string): Promise<Commit[]> {
  const page = async (n: number): Promise<GitHubCommit[]> => {
    const res = await fetch(`${env.GITHUB_API ?? "https://api.github.com"}/repos/${repo}/commits?per_page=100&page=${n}`, {
      headers: {
        accept: "application/vnd.github+json", "user-agent": `${SITE.host}-timeline`, "x-github-api-version": "2022-11-28",
        ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub commits for ${repo}: ${res.status}`);
    return res.json();
  };
  const list = (await Promise.all(Array.from({ length: COMMIT_PAGES }, (_, i) => page(i + 1)))).flat();
  return list
    .filter((c) => c.parents.length < 2 && c.author?.type !== "Bot")
    .map((c) => ({ sha: c.sha, repo, at: c.commit.committer.date, title: c.commit.message.split("\n")[0].replace(/ \(#\d+\)$/, "") }));
}

function syncCommits(env: Env): Promise<Commit[]> {
  commitsInflight ??= (async () => {
    const known = commitsCache?.commits ?? [];
    const repos = SITE.lanes.flatMap((l) => (l.repo ? [l.repo] : []));
    // A repository that can't be read keeps the commits it already had.
    const lists = await Promise.all(repos.map((repo) => repoCommits(env, repo).catch((err) => {
      console.error("commits", err);
      return known.filter((c) => c.repo === repo);
    })));
    commitsCache = { at: Date.now(), commits: lists.flat() };
    if (hasWork(env)) await env.WORK.put(COMMITS_KEY, JSON.stringify(commitsCache)).catch(() => {});
    return commitsCache.commits;
  })().finally(() => { commitsInflight = undefined; });
  return commitsInflight;
}

async function publicCommits(env: Env, ctx: ExecutionContext): Promise<Commit[]> {
  if (!commitsCache && hasWork(env)) {
    commitsCache = (await env.WORK.get<CommitsBlob>(COMMITS_KEY, "json").catch(() => null)) ?? undefined;
  }
  if (!commitsCache) return syncCommits(env);
  if (Date.now() - commitsCache.at > COMMITS_TTL_MS) ctx.waitUntil(syncCommits(env));
  return commitsCache.commits;
}

async function loadTimeline(env: Env, ctx: ExecutionContext, origin: string): Promise<Timeline> {
  const [sessions, commits, dash] = await Promise.all([
    publicCards(env, ctx),
    publicCommits(env, ctx),
    SITE.hasStats ? loadDashboard(env, ctx, origin) : undefined,
  ]);
  return buildTimeline({ lanes: SITE.lanes, sessions, commits, shots: SHOTS, ledger: dash?.hourly.length ? dash.hourly : undefined, now: Date.now() });
}

async function timelineResponse(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const res = Response.json(await loadTimeline(env, ctx, url.origin), {
    headers: { "cache-control": "public, max-age=30, stale-while-revalidate=120", "content-signal": CONTENT_SIGNAL, "x-content-type-options": "nosniff" },
  });
  return req.method === "HEAD" ? new Response(null, res) : res;
}

// Static pages carry empty <span data-visits="path"> cells, plus live slots and the timeline on /.
// Fill them while the page streams out, so numbers arrive with the page and never pop in.
async function withVisits(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const isHome = url.pathname === "/" || url.pathname === "/index.html";
  const [res, counts, dash, timeline] = await Promise.all([
    env.ASSETS.fetch(new Request(url, { method: req.method, headers: { accept: req.headers.get("accept") ?? "*/*" } })),
    loadVisits(ctx),
    SITE.hasStats ? loadDashboard(env, ctx, url.origin) : Promise.resolve(undefined),
    isHome ? loadTimeline(env, ctx, url.origin) : undefined,
  ]);
  if (res.status === 404) return notFoundResponse(req, url, env);
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  const out = new Response(res.body, res);
  out.headers.delete("etag");
  out.headers.set("cache-control", "public, max-age=10, stale-while-revalidate=60");
  out.headers.set("content-signal", CONTENT_SIGNAL);
  out.headers.set("content-security-policy", CSP);
  out.headers.set("x-frame-options", "DENY");
  out.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("link", `</llms.txt>; rel="describedby"; type="text/markdown"`);
  out.headers.append("vary", "Accept, User-Agent");

  const rw = new HTMLRewriter();
  if (counts) {
    const total = (key: string) => key.endsWith("/")
      ? Object.entries(counts).reduce((sum, [path, n]) => (path.startsWith(key) ? sum + n : sum), 0)
      : counts[key] ?? 0;
    rw.on("[data-visits]", { element: (el) => { el.setInnerContent(total(el.getAttribute("data-visits") ?? "").toLocaleString("en-US")); } });
  }
  const pHtml = presenceHtml(dash?.presence);
  if (pHtml) rw.on("[data-presence]", {
    element: (el) => { el.setInnerContent(el.getAttribute("data-presence") === "short" ? presenceHtml(dash?.presence, true) : pHtml, { html: true }); },
  });
  const sHtml = liveStatsHtml(dash?.summary);
  if (sHtml) rw.on("[data-stats]", { element: (el) => { el.setInnerContent(sHtml, { html: true }); } });
  if (timeline?.days.length) {
    const view = { metric: "commits" as const, lane: null, more: new Set<string>(), open: new Set(firstOpen(timeline)) };
    rw.on("[data-timeline]", { element: (el) => { el.setInnerContent(timelineHtml(timeline, SITE.lanes, view), { html: true }); } });
    const week = windowHtml(timeline.window);
    rw.on("[data-week]", { element: (el) => { el.removeAttribute("hidden"); el.setInnerContent(week, { html: true }); } });
  }
  return rw.transform(out);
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
async function wellKnownSkill(req: Request, url: URL, env: Env, ctx: ExecutionContext, rel: string): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(rel); } catch { return new Response("Bad request", { status: 400 }); }
  if (decoded.includes("\\") || !/^[a-z0-9-]+\/.+$/.test(decoded) || decoded.split("/").includes("..")) {
    return new Response("Not found", { status: 404 });
  }
  const target = new URL(`/skills/${decoded}`, url.origin);
  if (!target.pathname.startsWith("/skills/")) return new Response("Not found", { status: 404 });
  const res = await env.ASSETS.fetch(new Request(target));
  if (!res.ok) return res;
  if (req.method === "GET") recordAgentRead(ctx, `skills/${decoded}`);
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
          getAgentVisits: () => visitsOf(ctx).agentCounts(),
          onAgentRead: (p) => recordAgentRead(ctx, p),
          getWorkCards: () => publicCards(env, ctx),
        });
      }
      if (path === "/visit") return countVisit(req, env, ctx, url);
      if (path === "/api/visits") return visitsApi(req, ctx);
      if (isRead && path.startsWith("/media/")) return mediaResponse(req, env, path.slice("/media/".length));
      if (isRead && path === "/api/timeline") return timelineResponse(req, env, ctx, url);
      if (path === "/api/presence") return presenceApi(req, env, ctx);
      if (path === "/api/stats/summary") return statsSummary(req, ctx);
      if (path === "/api/stats/cursor") return statsCursor(req, env, ctx);
      if (path === "/api/stats/ingest") return statsIngest(req, env, ctx, url);
      if (path === "/api/stats/webhook") return statsWebhook(req, env, ctx);
      if (path.startsWith("/api/admin/")) return adminApi(path, req, env, ctx, url);
      // The pages were renamed; old links keep working, query and all.
      if (path === "/work" || path === "/stats") {
        return Response.redirect(`${url.origin}${path === "/work" ? "/build-log" : "/metadata"}${url.search}`, 301);
      }
      if (isRead && path === "/metadata") return statsResponse(req, url, env, ctx);
      if (isRead && path === "/build-log") return workResponse(req, url, env, ctx);
      if (isRead && path === "/agents/bundle.md") return agentsBundleResponse(req, url, env, ctx);
      if ((path === "/review" || path.startsWith("/review/")) && hasReview(env)) {
        if (!(await accessVerified(req, env))) return new Response("Forbidden", { status: 403 });
        if (req.method === "POST") {
          if (!isSameOrigin(req, url)) return new Response("Forbidden", { status: 403 });
          publicCardsCache = undefined;
          return decide(path, url, req, env);
        }
        return htmlReply(req, await reviewPage(env, url.searchParams.get("msg")));
      }
      if (isRead) {
        if (path === "/feed.xml") return feedResponse(req, url, env);
        if (path === "/search") return searchResponse(req, url, env);
        const skillMatch = path.match(/^\/\.well-known\/(?:agent-skills|skills)\/(.+)$/);
        if (skillMatch && skillMatch[1] !== "index.json") return wellKnownSkill(req, url, env, ctx, skillMatch[1]);
        if (path === "/" && wantsMarkdown(req)) return llmsResponse(req, url, env);
        if (isTerminalClient(req)) {
          const seg = path === "/" ? "" : path.slice(1);
          if (!seg.includes("/")) {
            const term = await terminalIndexResponse(req, url, env, ctx, seg || undefined);
            if (term) return term;
          }
        }
      }
      if (path.endsWith(".md")) return markdownPage(req, url, env, ctx);
      if (isRead) return withVisits(req, env, ctx, url);
      return env.ASSETS.fetch(req);
    } catch (err) {
      console.error(err);
      if (url.searchParams.has("json") || (req.headers.get("accept")?.includes("application/json") ?? false)) {
        return Response.json({ ok: false, msg: err instanceof Error ? err.message : "Server error" }, { status: 500 });
      }
      return htmlReply(req, layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`, { noindex: true }), { status: 500 });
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

function gh(env: RepoEnv, path: string, accept = "application/vnd.github+json"): Promise<Response> {
  return fetch(`${env.GITHUB_API ?? "https://api.github.com"}/repos/${env.WORKLOG_REPO}${path}`, {
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept, "user-agent": `${SITE.host}-review`, "x-github-api-version": "2022-11-28" },
  });
}

type CardRef = { path: string; sha: string };

async function cardPaths(env: RepoEnv): Promise<Map<string, CardRef>> {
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

async function readCard(env: RepoEnv, path: string, sha?: string): Promise<Card> {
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

type WorkGroupMedia = { key: string; kind: "image" | "video"; role?: string; caption?: string };
type WorkGroup = {
  id: string; title: string; date_range?: string;
  phases?: string[]; proofs?: string[]; gains?: string[];
  metrics?: { label: string; value: string }[];
  media?: WorkGroupMedia[];
  card_ids?: string[];
};
type ProjectGroups = { project: string; updated?: string; groups: WorkGroup[] };
type PublicGroupsBlob = { at: number; shas: Record<string, string>; projects: ProjectGroups[] };

const PUBLIC_GROUPS_KEY = "public_groups_v1";
let publicGroupsCache: { at: number; projects: ProjectGroups[] } | undefined;
let publicGroupsInflight: Promise<ProjectGroups[]> | undefined;

// Pictures taken off the site. The files stay in storage, so removing a key here brings one back.
const HIDDEN_MEDIA = new Set([
  "2f4d991526e9.jpg", "1e98b2151263.png", "8e98b6774b53.png", "a13f9332254f.png",
  "098d16233a36.png", "348f6d8ca9a7.png", "92e9f525de4c.png", "7b9ed1ddc068.png",
]);

async function mediaResponse(req: Request, env: Env, key: string): Promise<Response> {
  if (!env.MEDIA || HIDDEN_MEDIA.has(key.toLowerCase()) || !/^[0-9a-f]{12}\.(?:png|jpe?g|webp|gif|mp4|webm)$/i.test(key)) {
    return new Response("Not found", { status: 404 });
  }
  const rangeHeader = req.headers.get("range");
  let range: R2Range | undefined;
  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
    if (m) {
      const offset = Number(m[1]);
      range = m[2] ? { offset, length: Number(m[2]) - offset + 1 } : { offset };
    }
  }
  const obj = req.method === "HEAD" ? await env.MEDIA.head(key) : await env.MEDIA.get(key, range ? { range } : undefined);
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  if (req.method === "HEAD") {
    headers.set("content-length", String(obj.size));
    return new Response(null, { status: 200, headers });
  }
  const body = (obj as R2ObjectBody).body;
  if (range && "offset" in range) {
    const start = range.offset;
    const len = range.length !== undefined ? Math.min(range.length, obj.size - start) : obj.size - start;
    const end = start + len - 1;
    headers.set("content-range", `bytes ${start}-${end}/${obj.size}`);
    headers.set("content-length", String(len));
    return new Response(body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(body, { status: 200, headers });
}

async function syncPublicGroups(env: Env, existing?: PublicGroupsBlob | null): Promise<ProjectGroups[]> {
  if (publicGroupsInflight) return publicGroupsInflight;
  publicGroupsInflight = (async () => {
    try {
      if (!hasRepo(env)) return existing?.projects ?? [];
      const res = await gh(env, "/git/trees/main?recursive=1");
      if (!res.ok) return existing?.projects ?? [];
      const { tree } = (await res.json()) as { tree: { path: string; type: string; sha: string }[] };
      const refs = tree.filter((t) => t.type === "blob" && /^groups\/[a-z0-9-]+\.json$/i.test(t.path));
      const prevMap = new Map<string, ProjectGroups>((existing?.projects ?? []).map((p) => [p.project.toLowerCase(), p]));
      const prevShas = existing?.shas ?? {};
      const nextProjects: ProjectGroups[] = [];
      const nextShas: Record<string, string> = {};
      for (const ref of refs) {
        const slug = ref.path.slice("groups/".length, -".json".length).toLowerCase();
        const cached = prevMap.get(slug);
        if (cached && prevShas[ref.path] === ref.sha) {
          nextProjects.push(cached);
          nextShas[ref.path] = ref.sha;
          continue;
        }
        const raw = await gh(env, `/contents/${ref.path}?ref=main`, "application/vnd.github.raw+json");
        if (!raw.ok) continue;
        const parsed = (await raw.json()) as ProjectGroups;
        if (parsed?.project && Array.isArray(parsed.groups)) {
          nextProjects.push(parsed);
          nextShas[ref.path] = ref.sha;
        }
      }
      publicGroupsCache = { at: Date.now(), projects: nextProjects };
      if (hasWork(env)) {
        await env.WORK.put(PUBLIC_GROUPS_KEY, JSON.stringify({ at: Date.now(), shas: nextShas, projects: nextProjects } satisfies PublicGroupsBlob)).catch(() => {});
      }
      return nextProjects;
    } catch (err) {
      console.error("public groups", err);
      return existing?.projects ?? publicGroupsCache?.projects ?? [];
    }
  })().finally(() => { publicGroupsInflight = undefined; });
  return publicGroupsInflight;
}

async function publicGroups(env: Env, ctx?: ExecutionContext): Promise<ProjectGroups[]> {
  if (publicGroupsCache) {
    if (ctx && Date.now() - publicGroupsCache.at > CARDS_TTL_MS) ctx.waitUntil(syncPublicGroups(env));
    return publicGroupsCache.projects;
  }
  if (hasWork(env)) {
    const kv = await env.WORK.get<PublicGroupsBlob>(PUBLIC_GROUPS_KEY, "json").catch(() => null);
    if (kv?.projects?.length) {
      publicGroupsCache = { at: Date.now(), projects: kv.projects };
      if (ctx && Date.now() - kv.at > PUBLIC_CARDS_KV_TTL_MS) ctx.waitUntil(syncPublicGroups(env, kv));
      return kv.projects;
    }
    return syncPublicGroups(env, kv);
  }
  return syncPublicGroups(env, null);
}

const approved = (env: WorkEnv): Promise<Card[]> => env.WORK.get<Card[]>(APPROVED_KEY, "json").then((v) => v ?? []);

const PUBLIC_CARDS_KEY = "public_cards_v1";
const PUBLIC_CARDS_KV_TTL_MS = 300_000; // 5 minutes before background refresh
const MAX_FETCH_PER_SYNC = 12; // stay well below Cloudflare Workers' 50-subrequest cap

type PublicCardsBlob = { at: number; shas: Record<string, string>; cards: Card[]; complete: boolean };

const cardSortKey = (c: Card) => c.source?.ended_at ?? c.source?.started_at ?? `${c.date}T00:00:00Z`;
const compareCardsDesc = (a: Card, b: Card) =>
  b.date.localeCompare(a.date) || cardSortKey(b).localeCompare(cardSortKey(a)) || a.id.localeCompare(b.id);

async function syncPublicCards(env: Env, existing?: PublicCardsBlob | null): Promise<Card[]> {
  if (publicCardsInflight) return publicCardsInflight;
  publicCardsInflight = (async () => {
    try {
      if (!hasRepo(env)) {
        const list = hasWork(env) ? await approved(env) : [];
        publicCardsCache = { at: Date.now(), cards: list };
        return list;
      }
      const [paths, done, prev] = await Promise.all([
        cardPaths(env),
        hasWork(env) ? decisions(env) : Promise.resolve(new Map<string, Decision>()),
        existing !== undefined
          ? Promise.resolve(existing)
          : hasWork(env)
            ? env.WORK.get<PublicCardsBlob>(PUBLIC_CARDS_KEY, "json").catch(() => null)
            : Promise.resolve(null),
      ]);

      const prevCards = new Map<string, Card>((prev?.cards ?? []).map((c) => [c.id, c]));
      const prevShas = prev?.shas ?? {};
      const nextCards: Card[] = [];
      const nextShas: Record<string, string> = {};
      const toFetch: [string, CardRef][] = [];

      for (const [id, ref] of paths) {
        if (done.get(id) === "rejected") continue;
        const cached = prevCards.get(id);
        if (cached && prevShas[id] === ref.sha) {
          nextCards.push(cached);
          nextShas[id] = ref.sha;
        } else {
          toFetch.push([id, ref]);
        }
      }

      // Fetch newest missing/changed cards first, strictly bounded per request to avoid Error 1101.
      toFetch.sort((a, b) => b[1].path.localeCompare(a[1].path));
      const batch = toFetch.slice(0, MAX_FETCH_PER_SYNC);
      if (batch.length) {
        const loaded = await Promise.all(batch.map(async ([id, ref]) => {
          const card = await readCard(env, ref.path, ref.sha).catch(() => null);
          return { id, sha: ref.sha, card };
        }));
        for (const { id, sha, card } of loaded) {
          if (!card) continue;
          nextShas[id] = sha;
          if (scanCardDetailed(card).blocks.length === 0) nextCards.push(card);
        }
      }

      nextCards.sort(compareCardsDesc);
      const complete = toFetch.length <= MAX_FETCH_PER_SYNC;
      publicCardsCache = { at: Date.now(), cards: nextCards };
      if (hasWork(env)) {
        await env.WORK.put(PUBLIC_CARDS_KEY, JSON.stringify({
          at: Date.now(), shas: nextShas, cards: nextCards, complete,
        } satisfies PublicCardsBlob)).catch(() => {});
      }
      return nextCards;
    } catch (err) {
      console.error("public cards", err);
      if (existing?.cards?.length) return existing.cards;
      if (hasWork(env)) {
        try { return await approved(env); } catch {}
      }
      return publicCardsCache?.cards ?? [];
    }
  })().finally(() => { publicCardsInflight = undefined; });
  return publicCardsInflight;
}

async function publicCards(env: Env, ctx?: ExecutionContext): Promise<Card[]> {
  if (publicCardsCache) {
    if (ctx && Date.now() - publicCardsCache.at > CARDS_TTL_MS) ctx.waitUntil(syncPublicCards(env));
    return publicCardsCache.cards;
  }
  if (hasWork(env)) {
    const kv = await env.WORK.get<PublicCardsBlob>(PUBLIC_CARDS_KEY, "json").catch(() => null);
    if (kv?.cards?.length) {
      publicCardsCache = { at: Date.now(), cards: kv.cards };
      if (ctx && (!kv.complete || Date.now() - kv.at > PUBLIC_CARDS_KV_TTL_MS)) {
        ctx.waitUntil(syncPublicCards(env, kv));
      }
      return kv.cards;
    }
    return syncPublicCards(env, kv);
  }
  return syncPublicCards(env, null);
}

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
    list = [card, ...list.filter((c) => c.id !== id)].sort(compareCardsDesc);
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
<p class="muted"><a href="/build-log">Public page</a> · <a href="/cdn-cgi/access/logout">Sign out</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<h2>Pending (<span data-pending-count>${cards.length}</span>)</h2>
${pendingHtml}
${decidedHtml ? `<details><summary>Decided (${live.length + rejected.length})</summary><ul class="plain">${decidedHtml}</ul></details>` : ""}`, { noindex: true });
}

function workTelemetryLine(cards: Card[]): string {
  const parts: string[] = [`${cards.length} ${cards.length === 1 ? "session" : "sessions"}`];
  const secs = cards.reduce((s, c) => s + (c.source?.active_seconds ?? c.source?.duration_seconds ?? 0), 0);
  if (secs > 0) parts.push(`${formatDuration(secs)} active`);
  const turns = cards.map((c) => c.source?.turns ?? 0).filter((n) => n > 0).sort((a, b) => a - b);
  if (turns.length) parts.push(`median ${turns[Math.floor(turns.length / 2)]} turns`);
  let totalTok = 0, cacheRead = 0;
  for (const c of cards) {
    const t = c.source?.tokens;
    if (!t) continue;
    totalTok += (t.input ?? 0) + (t.output ?? 0) + (t.cache_read ?? 0) + (t.cache_write ?? 0);
    cacheRead += t.cache_read ?? 0;
  }
  if (totalTok > 0) {
    const pct = Math.round((cacheRead / totalTok) * 100);
    parts.push(`${formatTokens(totalTok)} tokens${pct > 0 ? ` (${pct}% cached)` : ""}`);
  }
  return `<p class="telemetry">${esc(parts.join(" · "))}</p>`;
}

async function workResponse(req: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const [all, allGroups] = await Promise.all([publicCards(env, ctx), publicGroups(env, ctx)]);
  const tech = (url.searchParams.get("tech") ?? "").trim().slice(0, 64);
  const kind = (url.searchParams.get("kind") ?? "").trim().slice(0, 64);
  const project = (url.searchParams.get("project") ?? "").trim().slice(0, 64);
  const model = (url.searchParams.get("model") ?? "").trim().slice(0, 64);
  const tLow = tech.toLowerCase(), kLow = kind.toLowerCase(), pLow = project.toLowerCase(), mLow = model.toLowerCase();

  const cards = all.filter((c) => {
    if (kLow && c.kind.toLowerCase() !== kLow) return false;
    if (pLow && (c.project ?? "").toLowerCase() !== pLow) return false;
    if (mLow && !(c.source?.models ?? []).some((m) => m.toLowerCase() === mLow)) return false;
    if (tLow) {
      const stack = [...(c.skills ?? []), ...(c.languages ?? []), ...(c.libraries ?? []), ...(c.tools ?? [])];
      if (!stack.some((s) => s.toLowerCase() === tLow)) return false;
    }
    return true;
  });

  if (wantsMarkdown(req) || isTerminalClient(req)) {
    const lines = [`# Build log`, ""];
    if (tech || kind || project || model) lines.push(`Filter: ${[tech && `tech=${tech}`, kind && `kind=${kind}`, project && `project=${project}`, model && `model=${model}`].filter(Boolean).join(", ")}`, "");
    lines.push(`${cards.length} of ${all.length} sessions`, "");
    for (const c of cards.slice(0, 50)) {
      const pUrl = projectUrl(c.project);
      const projLabel = c.project ? (pUrl ? `[${c.project}](${pUrl})` : c.project) : "";
      lines.push(`- **${c.title}** (${c.date}${projLabel ? ` · ${projLabel}` : ""} · ${c.kind})`);
      const lead = c.takeaway || c.summary || c.result || "";
      if (lead) lines.push(`  ${lead}`);
    }
    return mdReply(req, lines.join("\n") + "\n", {
      contentType: isTerminalClient(req) ? "text/plain; charset=utf-8" : "text/markdown; charset=utf-8",
      vary: "Accept, User-Agent",
    });
  }

  if (!all.length) {
    return htmlReply(req, layout("build-log", `<h1 class="ftitle">build-log/</h1><p class="lede">Nothing here yet.</p>`, { heading: false }), { cache: "public, max-age=30, stale-while-revalidate=60", vary: "Accept, User-Agent" });
  }

  const tally = (pick: (c: Card) => string[] | undefined) => {
    const m = new Map<string, number>();
    for (const c of all) for (const x of new Set(pick(c) ?? [])) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  // Each facet is a narrow bar chart: the most used values as rows whose bar is their share of the top one,
  // six on a wide screen and four on a phone, and the rest behind a native disclosure. Every row filters.
  const TOP = 6, PHONE_TOP = 4;
  const facetDefs = [
    { name: "projects", param: "project", active: pLow, items: tally((c) => (c.project ? [c.project] : [])) },
    { name: "skills", param: "tech", active: tLow, items: tally((c) => c.skills) },
    { name: "languages", param: "tech", active: tLow, items: tally((c) => c.languages) },
    { name: "libraries", param: "tech", active: tLow, items: tally((c) => c.libraries) },
    { name: "tools", param: "tech", active: tLow, items: tally((c) => c.tools) },
    { name: "LLMs", param: "model", active: mLow, items: tally((c) => c.source?.models) },
  ];
  const facets = facetDefs
    .map(({ name, param, active, items }) => {
      if (!items.length) return "";
      const max = items[0][1];
      const row = ([n, c]: [string, number], i: number) => {
        const on = active === n.toLowerCase();
        const href = on ? "/build-log" : `/build-log?${param}=${encodeURIComponent(n)}`;
        const pct = Math.max(2, Math.round((c / max) * 100));
        return `<li${i >= PHONE_TOP && i < TOP ? ` class="wide"` : ""}><a href="${href}" style="--p:${pct}%"${on ? ` aria-current="true"` : ""} title="${esc(n)}: ${c} ${c === 1 ? "session" : "sessions"}"><span class="bl">${esc(n)}</span><span class="bc">${c}</span></a></li>`;
      };
      const top = items.slice(0, TOP), rest = items.slice(TOP);
      // Keep an active filter visible even when it sits past the first few.
      const opened = items.slice(PHONE_TOP).some(([n]) => n.toLowerCase() === active) ? " open" : "";
      const more = items.length > PHONE_TOP
        ? `<details class="fmore${rest.length ? "" : " phone"}"${opened}><summary>${rest.length ? `<span class="wide">${rest.length}</span>` : ""}<span class="narrow">${items.length - PHONE_TOP}</span> more<span class="visually-hidden"> ${name}</span><span class="arr" aria-hidden="true">→</span></summary>${rest.length ? `<ol class="brows">${rest.map((x, i) => row(x, i + TOP)).join("")}</ol>` : ""}</details>`
        : "";
      return `<section class="fchart"><h2 class="fk">${name}<span>${items.length}</span></h2><ol class="brows">${top.map(row).join("")}</ol>${more}</section>`;
    })
    .join("");

  const activeProjUrl = project ? projectUrl(project) : undefined;
  const projExtHtml = activeProjUrl
    ? `<a href="${esc(activeProjUrl)}" rel="noopener">${esc(shortProjectLinkLabel(activeProjUrl))} ↗</a>`
    : "";
  const filterNote = tech || kind || project || model
    ? `<p class="filtered">Showing ${cards.length} of ${all.length} with <b>${esc(tech || kind || project || model)}</b>${projExtHtml}<a href="/build-log">Clear</a></p>`
    : "";

  const byMonth = new Map<string, Card[]>();
  for (const c of cards) {
    const m = c.date.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), c]);
  }
  // Ten newest entries per month, then the rest behind "show more", like the folders on the homepage.
  // An even count keeps the stripes in step across the two lists.
  const SHOWN = 10;
  const timeline = cards.length
    ? [...byMonth].map(([m, cs]) => {
        const first = cs.slice(0, SHOWN), rest = cs.slice(SHOWN);
        const later = rest.length
          ? `<details class="later"><summary class="more">show ${rest.length} more<span class="arr" aria-hidden="true">→</span></summary><ol class="log">${rest.map(workEntry).join("")}</ol></details>`
          : "";
        return `<section class="month"><h2 class="mhead">${monthName(m)}<span>${cs.length}</span></h2><ol class="log">${first.map(workEntry).join("")}</ol>${later}</section>`;
      }).join("")
    : `<p class="lede">No sessions matched that filter. <a href="/build-log">Show everything</a></p>`;

  const matchingGroups = (!tech && !kind && !model)
    ? allGroups.filter((pg) => !pLow || pg.project.toLowerCase() === pLow)
    : [];
  const groupsHtml = matchingGroups.length
    ? `<section class="wgroups" aria-label="Visual highlights">${matchingGroups.map((pg) => {
        const pUrl = projectUrl(pg.project);
        const headLink = pUrl ? ` <a class="wproj-ext" href="${esc(pUrl)}" rel="noopener">${esc(shortProjectLinkLabel(pUrl))} ↗</a>` : "";
        return `<h2 class="mhead">${esc(pg.project)} visuals &amp; milestones${headLink}<span>${pg.groups.length}</span></h2>` +
          pg.groups.map((g) => {
            const tags = [...(g.gains ?? []), ...(g.proofs ?? [])].map((t) => `<span class="wtag">${esc(t)}</span>`).join("");
            const metrics = (g.metrics ?? []).map((m) => `<span class="wstat"><b>${esc(m.value)}</b> ${esc(m.label)}</span>`).join("");
            const media = (g.media ?? []).filter((m) => !HIDDEN_MEDIA.has(m.key)).map((m) => {
              const src = `/media/${encodeURIComponent(m.key)}`;
              const el = m.kind === "video"
                ? `<video src="${src}" autoplay loop muted playsinline controls preload="metadata"></video>`
                : `<img src="${src}" alt="${esc(m.caption ?? g.title)}" loading="lazy">`;
              return `<figure>${el}${m.caption ? `<figcaption>${esc(m.caption)}</figcaption>` : ""}</figure>`;
            }).join("");
            return `<article class="wgroup"><div class="wg-head"><h3>${esc(g.title)}</h3>${g.date_range ? `<span class="wg-date">${esc(g.date_range)}</span>` : ""}</div>${tags ? `<div class="wtags">${tags}</div>` : ""}${metrics ? `<div class="wmetrics">${metrics}</div>` : ""}${media ? `<div class="wmedia">${media}</div>` : ""}</article>`;
          }).join("");
      }).join("")}</section>`
    : "";

  const page = layout("build-log", `<h1 class="ftitle">build-log/</h1>
<h2 class="mhead first">Across all sessions</h2>
${workTelemetryLine(cards)}
<section class="facets" aria-label="Filter by">${facets}</section>
${filterNote}
${groupsHtml}
${timeline}`, { heading: false });
  return htmlReply(req, page, { cache: "public, max-age=30, stale-while-revalidate=120", vary: "Accept, User-Agent" });
}

function projectUrl(name?: string): string | undefined {
  if (!name || !SITE.building?.length) return undefined;
  const low = name.trim().toLowerCase();
  return SITE.building.find((b) => b.name.toLowerCase() === low)?.url;
}

function shortProjectLinkLabel(href: string): string {
  try {
    const u = new URL(href);
    const path = u.pathname.replace(/^\/+|\/+$/g, "");
    if (u.hostname === "github.com" && path) return path;
    return u.hostname.replace(/^www\./, "");
  } catch {
    return href;
  }
}

// One session on /build-log: its title and date, where it happened, what came of it, and the skills it used.
function workEntry(c: Card): string {
  const link = (param: string, value?: string) =>
    value ? `<a href="/build-log?${param}=${encodeURIComponent(value)}">${esc(value)}</a>` : "";
  const pUrl = projectUrl(c.project);
  const s = c.source;
  const secs = s?.active_seconds ?? s?.duration_seconds;
  const meta = [
    link("project", c.project),
    pUrl ? `<a href="${esc(pUrl)}" rel="noopener" title="${esc(`${c.project} (${shortProjectLinkLabel(pUrl)})`)}">${esc(shortProjectLinkLabel(pUrl))} ↗</a>` : "",
    link("kind", c.kind),
    s?.app ? `<span>${esc(s.app)}</span>` : "",
    secs !== undefined ? `<span>${esc(formatDuration(secs))}</span>` : "",
  ].filter(Boolean).join(` <span class="sep" aria-hidden="true">·</span> `);
  const text = c.takeaway || c.result || c.summary || "";
  const short = shortDate(c.date);
  const skills = c.skills?.length
    ? `<p class="tags">${c.skills.map((x) => `<a href="/build-log?tech=${encodeURIComponent(x)}">${esc(x)}</a>`).join("")}</p>`
    : "";
  return `<li class="entry"><div class="ehead"><h3>${esc(c.title)}</h3><time class="n" datetime="${esc(c.date)}"${short ? ` data-s="${esc(short)}"` : ""}>${esc(c.date)}</time></div>${meta ? `<p class="emeta">${meta}</p>` : ""}${text ? `<p class="etext">${esc(text)}</p>` : ""}${skills}</li>`;
}

function shortDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

async function statsResponse(req: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const [dash, humanCounts, agentCounts] = await Promise.all([
    loadDashboard(env, ctx, url.origin),
    loadVisits(ctx).then((v) => v ?? {}),
    loadAgentVisits(ctx),
  ]);
  if (!dash) return htmlReply(req, layout("metadata", `<h1 class="ftitle">metadata/</h1><p class="lede">Stats haven't been counted yet.</p>`, { heading: false }), { status: 404 });

  const { summary, weekly, presence } = dash;
  const humanTotal = Object.values(humanCounts).reduce((a, b) => a + b, 0);
  const agentTotal = Object.values(agentCounts).reduce((a, b) => a + b, 0);

  if (isTerminalClient(req)) {
    const color = !url.searchParams.has("plain") && !req.headers.has("no-color");
    const text = renderStatsTerminal(summary, weekly, humanTotal, agentTotal, presence, SITE.host, color);
    return new Response(req.method === "HEAD" ? null : text, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=30", vary: "Accept, User-Agent", "content-signal": CONTENT_SIGNAL },
    });
  }

  if (wantsMarkdown(req)) {
    const lines = [
      `# Stats`,
      "",
      `Status: ${presence.online ? "Online now" : `Last shipped ${relativeTime(presence.lastShippedAt) || "recently"}`}`,
      `Commits: ${summary.totals.commits.toLocaleString("en-US")}`,
      `Pull requests merged: ${summary.pullRequests.totals.merged.toLocaleString("en-US")}`,
      `Lines: +${summary.totals.additions.toLocaleString("en-US")} / -${summary.totals.deletions.toLocaleString("en-US")}`,
      `Projects: ${summary.totals.projects} · Active weeks: ${summary.totals.activeWeeks}`,
      `Reads: ${humanTotal.toLocaleString("en-US")} human visits · ${agentTotal.toLocaleString("en-US")} agent reads`,
      "",
      `## By year`,
      ...summary.years.map((y) => `- ${y.year}: ${y.commits.toLocaleString("en-US")} commits (+${y.additions.toLocaleString("en-US")} / -${y.deletions.toLocaleString("en-US")})`),
    ];
    return mdReply(req, lines.join("\n") + "\n", { vary: "Accept, User-Agent" });
  }

  const prByYear = new Map(summary.pullRequests.years.map((y) => [y.year, y.merged]));
  const points = weekly.length >= 3 ? weeklyToPoints(weekly) : yearlyToPoints(summary);
  const chartSvg = activityStripHtml(points) + activityChartsHtml(points);

  const fmt = (v: number) => v.toLocaleString("en-US");
  const rows = [...summary.years].reverse().map((y) =>
    `<tr><td>${y.year}</td><td>${fmt(y.commits)}</td><td>${fmt(prByYear.get(y.year) ?? 0)}</td><td class="add">+${fmt(y.additions)}</td><td class="del">−${fmt(y.deletions)}</td></tr>`,
  ).join("");

  const pBadge = presenceHtml(presence);
  const body = `<h1 class="ftitle">metadata/</h1>
${pBadge ? `<p class="presence">${pBadge}</p>` : ""}
<ul class="stats"><li><b>${fmt(summary.totals.commits)}</b> commits</li><li><b>${fmt(summary.pullRequests.totals.merged)}</b> pull requests merged</li><li class="diff"><span class="add">+${fmt(summary.totals.additions)}</span> <span class="del">−${fmt(summary.totals.deletions)}</span></li><li><b>${fmt(summary.totals.projects)}</b> projects</li><li><b>${fmt(summary.totals.activeWeeks)}</b> active weeks</li></ul>
<h2 class="mhead">${weekly.length >= 3 ? `Recent activity<span>last ${weekly.length} weeks</span>` : "Activity by year"}</h2>
${chartSvg}
<h2 class="mhead">Human visits vs. agent reads</h2>
${audienceSplitHtml(humanTotal, agentTotal)}
<h2 class="mhead">Languages<span>projects</span></h2>
${languageBarsHtml(summary.languages)}
<h2 class="mhead">By year</h2>
<table class="stats-table"><thead><tr><th>Year</th><th>Commits</th><th><abbr title="Pull requests">PRs</abbr> merged</th><th>Added</th><th>Removed</th></tr></thead><tbody>${rows}</tbody></table>`;

  return htmlReply(req, layout("metadata", body, { heading: false }), {
    cache: "public, max-age=30, stale-while-revalidate=120",
    vary: "Accept, User-Agent",
  });
}

async function agentsBundleResponse(req: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const folders = await loadFolders(env, url.origin);
  const agents = folders.find((f) => f.name === "agents");
  if (!agents?.files.length) return new Response("Not found", { status: 404 });
  const parts = await Promise.all(
    agents.files.map(async (f) => {
      const res = await env.ASSETS.fetch(new Request(`${url.origin}/${f.path}`));
      if (!res.ok) return "";
      const { body } = splitFrontMatter(await res.text());
      return `<!-- ${f.path} -->\n${body.trim()}`;
    }),
  );
  if (req.method === "GET") recordAgentRead(ctx, "agents/bundle.md");
  const bundled = `# ${SITE.host} agent rules\n\n` + parts.filter(Boolean).join("\n\n---\n\n") + "\n";
  return mdReply(req, bundled, {
    headers: { "cache-control": "public, max-age=300, stale-while-revalidate=86400", "access-control-allow-origin": "*" },
  });
}

// ---------- markdown ----------

async function markdownPage(req: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const rendered = wantsHtml(req, url);
  if (rendered) {
    const cached = markdownCache.get(url.pathname);
    if (cached) {
      return htmlReply(req, cached, {
        cache: "public, max-age=60, stale-while-revalidate=86400",
        vary: "Accept",
        headers: { "x-rendered": "markdown", link: `<${url.pathname}?raw>; rel="alternate"; type="text/markdown"` },
      });
    }
  }
  // For HTML, fetch the file without the browser's If-None-Match / If-Modified-Since:
  // those validate the raw file, and a 304 would keep a cached plain-text copy on screen.
  const [res, bl] = await Promise.all([
    env.ASSETS.fetch(rendered ? new Request(url.origin + url.pathname) : req),
    rendered ? backlinks(env, url) : Promise.resolve(""),
  ]);
  if (!res.ok) {
    if (res.status === 404 && (req.method === "GET" || req.method === "HEAD")) return notFoundResponse(req, url, env);
    const out = new Response(res.body, res);
    out.headers.append("vary", "Accept");
    return out;
  }
  const raw = await res.text();
  if (!rendered) {
    if (req.method === "GET" && (wantsMarkdown(req) || isTerminalClient(req))) {
      recordAgentRead(ctx, url.pathname);
    }
    // Clients asking for text/markdown get text/markdown; browsers clicking ?raw get text/plain so it renders inline.
    return mdReply(req, raw, {
      status: res.status,
      base: res.headers,
      contentType: wantsMarkdown(req) ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      vary: "Accept",
    });
  }
  const page = renderMarkdown(raw, url.pathname, SITE.host);
  const body = `<article class="prose">${page.html}</article>${bl}<p class="raw"><a href="${esc(url.pathname)}?raw">View as markdown</a></p>`;
  const html = workerPage(page.title, body, {
    description: page.description,
    canonical: `${SITE.origin}${url.pathname}`,
    crumbs: crumb(url.pathname),
    mainClass: "note",
    alternateMd: `${url.pathname}?raw`,
  });
  if (markdownCache.size < 100) markdownCache.set(url.pathname, html);
  return htmlReply(req, html, {
    cache: "public, max-age=60, stale-while-revalidate=86400",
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
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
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
  return renderPage({ ...opts, site: SITE, title: `${title} · ${SITE.name}`, body, script: SCRIPT, style: STYLE });
}

// /build-log and /metadata share the homepage's width and its small mono headings. /review keeps the narrow column.
function layout(title: string, body: string, opts: { noindex?: boolean; heading?: boolean } = {}): string {
  const slug = title.toLowerCase();
  const wide = opts.heading === false;
  return workerPage(title, wide ? body : `<h1>${esc(title)}</h1>\n${body}`, {
    noindex: opts.noindex,
    description: `What ${SITE.name} has been building.`,
    canonical: `${SITE.origin}/${slug === "error" ? "" : slug}`,
    crumbs: `${crumbUp("/", SITE.host)}${crumbHere(slug, true)}`,
    mainClass: wide ? "page" : "plainpage",
  });
}

function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
