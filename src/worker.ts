// zack.md Worker. Static files come from public/; this handles:
//   /review   pending session cards from the private worklog repo, with
//             Approve and Reject (a bare-bones pull request). Behind
//             Cloudflare Access; the Worker also verifies the Access token.
//   /work     public page of approved cards
//   *.md      rendered as HTML for browsers; raw for everyone else (or ?raw)
//   /visit    counts a visit to a note (sent by the page once it's seen)
//   pages     the homepage, folder and label pages come from public/ with
//             their visit counts filled in on the way out
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { DurableObject } from "cloudflare:workers";
import { scanCard } from "../aggregator/privacy";
import skillsTaxonomy from "../aggregator/skills.json";
import { renderMarkdown, wantsHtml } from "./markdown";
import { handlePublicMcp } from "./mcp";
import { SCRIPT, SPECULATION } from "./site.gen";
import { Stats, type DirectCommitRecord, type IngestBatch, type PrRecord } from "./stats";

export { Stats };

interface Env {
  ASSETS: Fetcher;
  WORK: KVNamespace;
  ACCESS_TEAM_DOMAIN: string; // e.g. team.cloudflareaccess.com
  ACCESS_AUD: string; // Application Audience tag of the Access app for /review
  GITHUB_TOKEN: string; // fine-grained, read-only Contents on the worklog repo
  WORKLOG_REPO?: string; // default nvsd/worklog
  GITHUB_API?: string; // default https://api.github.com (override for local testing)
  STATS_INGEST_SECRET?: string; // bearer token for /api/stats/cursor and /api/stats/ingest
  GITHUB_WEBHOOK_SECRET?: string; // HMAC secret for /api/stats/webhook
}

type CardSource = {
  app: string;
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

const APPROVED_KEY = "approved"; // one JSON array of approved cards, newest first

// Files that moved into folders keep working at their old addresses.
const MOVED: Record<string, string> = {
  "/notes/deep-not-wide.md": "/product/deep-not-wide.md",
  "/notes/posthog-first-1000-users.md": "/startups/posthog-first-1000-users.md",
  "/voice.md": "/agents/voice.md",
  "/taxonomy.md": "/agents/taxonomy.md",
};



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

// The paths that can be counted: every file the site lists.
async function listed(env: Env, origin: string): Promise<Set<string>> {
  const res = await env.ASSETS.fetch(new Request(origin + "/files.json"));
  if (!res.ok) return new Set();
  const folders = (await res.json()) as { files: { path: string }[] }[];
  return new Set(folders.flatMap((f) => f.files.map((file) => file.path)));
}

async function countVisit(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const path = decodeURIComponent((await req.text()).trim()).replace(/^\/+/, "");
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
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  let counts: Record<string, number> | undefined;
  try {
    counts = await visitsOf(ctx).counts();
  } catch (err) {
    console.error("visit counts", err); // the page still loads, with the cells left empty
  }
  const out = new Response(res.body, res);
  out.headers.delete("etag");
  out.headers.set("cache-control", "no-cache");
  if (!counts) return out;
  const total = (key: string) => key.endsWith("/")
    ? Object.entries(counts!).reduce((sum, [path, n]) => (path.startsWith(key) ? sum + n : sum), 0)
    : counts![key] ?? 0;
  return new HTMLRewriter()
    .on("[data-visits]", { element: (el) => { el.setInnerContent(total(el.getAttribute("data-visits") ?? "").toLocaleString("en-US")); } })
    .transform(out);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/visit") return countVisit(req, env, ctx, url);
      if (path === "/mcp") {
        return handlePublicMcp(req, {
          origin: url.origin,
          fetchAsset: (p) => env.ASSETS.fetch(new Request(url.origin + p)),
          getStats: () => statsOf(ctx).summary(),
          getVisits: () => visitsOf(ctx).counts(),
          getApprovedWork: async () => (await approved(env)) as unknown as Record<string, unknown>[],
        });
      }
      if (path === "/api/stats/summary") return statsSummary(req, ctx);
      if (path === "/api/stats/cursor") return statsCursor(req, env, ctx);
      if (path === "/api/stats/ingest") return statsIngest(req, env, ctx, url);
      if (path === "/api/stats/webhook") return statsWebhook(req, env, ctx);
      if (path.startsWith("/api/admin/")) return adminApi(path, req, env, ctx, url);
      if (path === "/work") return html(await workPage(env));
      if (MOVED[path]) return new Response(null, { status: 301, headers: { location: MOVED[path] + url.search } });
      if (path === "/review" || path.startsWith("/review/")) {
        if (!(await accessVerified(req, env))) return new Response("Forbidden", { status: 403 });
        if (req.method === "POST") return await decide(path, url, req, env);
        return html(await reviewPage(env, url.searchParams.get("msg")));
      }
      if (path.endsWith(".md")) return markdownPage(req, url, env);
      if (req.method === "GET" || req.method === "HEAD") return withVisits(req, env, ctx, url);
      return env.ASSETS.fetch(req);
    } catch (err) {
      console.error(err);
      if (url.searchParams.has("json") || req.headers.get("accept")?.includes("application/json")) {
        return Response.json({ ok: false, msg: err instanceof Error ? err.message : "Server error" }, { status: 500 });
      }
      return html(layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`), 500);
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

  const ownerLogin = (env.WORKLOG_REPO ?? "nvsd/worklog").split("/")[0]!.toLowerCase();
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
    // If this push is a PR merge commit, the pull_request webhook already counts all of its commits.
    if (payload.commits.some((c: any) => /^Merge pull request #\d+/.test(String(c?.message ?? "")))) {
      return Response.json({ ok: true, ignored: "pr-merge-push" });
    }
    const commits: DirectCommitRecord[] = [];
    for (const c of payload.commits) {
      if (!c?.id || c.distinct === false) continue;
      if (String(c.author?.username ?? "").toLowerCase() !== ownerLogin) continue;
      const msg = String(c.message ?? "");
      // Skip merge/squash commits that belong to a PR (the pull_request event and cursor sync count those).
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

function b64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function accessKeys(team: string, refresh = false): Promise<Jwk[]> {
  if (!refresh && certs && Date.now() - certs.at < 3600_000) return certs.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: ${res.status}`);
  certs = { at: Date.now(), keys: ((await res.json()) as { keys: Jwk[] }).keys };
  return certs.keys;
}

async function accessVerified(req: Request, env: Env): Promise<boolean> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const [h, p, sig] = token.split(".");
  if (!h || !p || !sig) return false;
  let header: { kid?: string; alg?: string }, claims: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number };
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  } catch {
    return false;
  }
  if (header.alg !== "RS256") return false;
  let jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN, true)).find((k) => k.kid === header.kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return false;
  const now = Date.now() / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return aud.includes(env.ACCESS_AUD) && claims.iss === `https://${env.ACCESS_TEAM_DOMAIN}` &&
    typeof claims.exp === "number" && claims.exp > now && (claims.nbf ?? 0) <= now + 60;
}

// ---------- private repo ----------

function gh(env: Env, path: string, accept = "application/vnd.github+json"): Promise<Response> {
  return fetch(`${env.GITHUB_API ?? "https://api.github.com"}/repos/${env.WORKLOG_REPO ?? "nvsd/worklog"}${path}`, {
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept, "user-agent": "zack.md-review", "x-github-api-version": "2022-11-28" },
  });
}

type CardRef = { path: string; sha: string };

async function cardPaths(env: Env): Promise<Map<string, CardRef>> {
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

async function readCard(env: Env, path: string, sha?: string): Promise<Card> {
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

// ---------- review ----------

async function decisions(env: Env): Promise<Map<string, Decision>> {
  const out = new Map<string, Decision>();
  let cursor: string | undefined;
  do {
    const page = await env.WORK.list<{ d: Decision }>({ prefix: "d:", cursor });
    for (const k of page.keys) out.set(k.name.slice(2), k.metadata?.d ?? "rejected");
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function approved(env: Env): Promise<Card[]> {
  return (await env.WORK.get<Card[]>(APPROVED_KEY, "json")) ?? [];
}

async function decide(path: string, url: URL, req: Request, env: Env): Promise<Response> {
  const m = path.match(/^\/review\/([0-9a-f]{12})\/(approve|reject|undo)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const [, id, action] = m;
  const wantsJson = url.searchParams.has("json") || (req.headers.get("accept")?.includes("application/json") ?? false);
  const respond = (msg: string, ok = true, status = 200) =>
    wantsJson
      ? new Response(JSON.stringify({ ok, id, action, msg }), {
          status,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        })
      : redirect(`/review?msg=${encodeURIComponent(msg)}`);

  let list = await approved(env);

  if (action === "undo") {
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list.filter((c) => c.id !== id)));
    await env.WORK.delete(`d:${id}`);
    return respond("Moved back to pending");
  }

  if (action === "approve") {
    const form = await req.formData().catch(() => null);
    const formPath = form?.get("path");
    const formSha = form?.get("sha");
    let ref: CardRef | undefined;
    if (typeof formPath === "string" && new RegExp(`^cards/\\d{4}-\\d{2}-\\d{2}/${id}\\.json$`).test(formPath)) {
      ref = { path: formPath, sha: typeof formSha === "string" ? formSha : "" };
    } else {
      ref = (await cardPaths(env)).get(id);
    }
    if (!ref) return respond("Card not found", false, 404);
    const card = await readCard(env, ref.path, ref.sha);
    const hits = scanCard(card);
    if (hits.length) return respond(`Not approved, looks private: ${hits[0]}`, false, 422);
    list = [card, ...list.filter((c) => c.id !== id)].sort((a, b) => b.date.localeCompare(a.date));
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list));
  }
  await env.WORK.put(`d:${id}`, "", { metadata: { d: action === "approve" ? "approved" : "rejected" } });
  return respond(action === "approve" ? "Approved" : "Rejected");
}

async function reviewPage(env: Env, msg: string | null): Promise<string> {
  const [paths, done, live] = await Promise.all([cardPaths(env), decisions(env), approved(env)]);
  const pending = [...paths].filter(([id]) => !done.has(id));
  const cards = await Promise.all(pending.map(([, ref]) => readCard(env, ref.path, ref.sha)));
  cards.sort((a, b) => b.date.localeCompare(a.date));

  const pendingHtml = cards.length
    ? cards.map((c) => {
        const ref = paths.get(c.id)!;
        const hits = scanCard(c);
        return `<article class="card" data-id="${c.id}" data-label="${esc(`${c.date} · ${c.title}`)}">
  ${cardBody(c, true)}
  ${hits.length ? `<p class="warn">Looks private: ${esc(hits.join("; "))}</p>` : ""}
  <div class="actions">
    <form method="post" action="/review/${c.id}/approve" data-decide="approve">
      <input type="hidden" name="path" value="${esc(ref.path)}">
      <input type="hidden" name="sha" value="${esc(ref.sha)}">
      <button ${hits.length ? "disabled" : ""}>Approve</button>
    </form>
    <form method="post" action="/review/${c.id}/reject" data-decide="reject">
      <button class="secondary">Reject</button>
    </form>
  </div>
</article>`;
      }).join("\n")
    : `<p class="muted" id="empty-msg">Nothing waiting.</p>`;

  const rejected = [...done].filter(([, d]) => d === "rejected").map(([id]) => id);
  const decidedHtml = [...live.map((c) => ({ id: c.id, label: `${c.date} · ${c.title}`, state: "approved" })),
    ...rejected.map((id) => ({ id, label: id, state: "rejected" }))]
    .map((d) => `<li data-id="${d.id}"><span class="muted">${d.state}</span> ${esc(d.label)} <form method="post" action="/review/${d.id}/undo" class="inline" data-decide="undo"><button class="link">undo</button></form></li>`)
    .join("");

  return layout("Review", `
<p class="muted"><a href="/work">Public page</a> · <a href="/cdn-cgi/access/logout">Sign out</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<h2>Pending (<span id="pending-count">${cards.length}</span>)</h2>
<div id="pending-list">${pendingHtml}</div>
<details id="decided-details"${decidedHtml ? "" : " hidden"}><summary>Decided (<span id="decided-count">${live.length + rejected.length}</span>)</summary><ul id="decided-list" class="plain">${decidedHtml}</ul></details>
<div id="toast" popover="manual" class="toast" role="status" aria-live="polite"></div>
<script>${REVIEW_SCRIPT}</script>`, true);
}

const REVIEW_SCRIPT = `(() => {
  const pendingList = document.getElementById("pending-list");
  const pendingCount = document.getElementById("pending-count");
  const decidedDetails = document.getElementById("decided-details");
  const decidedCount = document.getElementById("decided-count");
  const decidedList = document.getElementById("decided-list");
  const toast = document.getElementById("toast");
  const removedCards = new Map();
  let queue = Promise.resolve();
  let toastTimer;

  const notify = (text, isError = false) => {
    toast.textContent = text;
    toast.classList.toggle("error", isError);
    if (!toast.matches(":popover-open")) toast.showPopover();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.hidePopover(), isError ? 4500 : 2200);
  };

  const transition = (fn) =>
    document.startViewTransition ? document.startViewTransition(fn) : fn();

  const syncCounts = () => {
    const p = pendingList.querySelectorAll("article.card").length;
    const d = decidedList.querySelectorAll("li").length;
    pendingCount.textContent = p;
    decidedCount.textContent = d;
    decidedDetails.hidden = d === 0;
    const empty = document.getElementById("empty-msg");
    if (p === 0 && !empty) {
      const el = document.createElement("p");
      el.id = "empty-msg";
      el.className = "muted";
      el.textContent = "Nothing waiting.";
      pendingList.append(el);
    } else if (p > 0 && empty) {
      empty.remove();
    }
  };

  const makeDecidedRow = (id, state, label) => {
    const li = document.createElement("li");
    li.dataset.id = id;
    const s = document.createElement("span");
    s.className = "muted";
    s.textContent = state;
    const form = document.createElement("form");
    form.method = "post";
    form.action = "/review/" + id + "/undo";
    form.className = "inline";
    form.dataset.decide = "undo";
    const btn = document.createElement("button");
    btn.className = "link";
    btn.textContent = "undo";
    form.append(btn);
    li.append(s, " " + label + " ", form);
    return li;
  };

  document.addEventListener("submit", (e) => {
    const form = e.target.closest("form[data-decide]");
    if (!form) return;
    e.preventDefault();

    const action = form.dataset.decide;
    const body = new URLSearchParams(new FormData(form));
    const url = form.action + "?json=1";
    document.querySelector(".msg")?.remove();

    if (action === "approve" || action === "reject") {
      const card = form.closest("article.card");
      const id = card.dataset.id;
      const label = action === "approve" ? card.dataset.label : id;
      const nextSibling = card.nextElementSibling;
      const row = makeDecidedRow(id, action === "approve" ? "approved" : "rejected", label);
      removedCards.set(id, { card, nextSibling });

      card.style.viewTransitionName = "removing";
      transition(() => {
        card.remove();
        decidedList.prepend(row);
        syncCounts();
      });
      notify(action === "approve" ? "Approved" : "Rejected");

      queue = queue.then(async () => {
        try {
          const res = await fetch(url, { method: "POST", body, headers: { accept: "application/json" }, keepalive: true });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) throw new Error(data?.msg || "Request failed (" + res.status + ")");
        } catch (err) {
          card.style.viewTransitionName = "";
          transition(() => {
            row.remove();
            nextSibling?.isConnected ? pendingList.insertBefore(card, nextSibling) : pendingList.prepend(card);
            syncCounts();
          });
          notify(err.message || "Failed — restored card", true);
        }
      });
    } else if (action === "undo") {
      const li = form.closest("li");
      const id = li.dataset.id;
      const nextLi = li.nextElementSibling;
      const saved = removedCards.get(id);

      transition(() => {
        li.remove();
        if (saved) {
          saved.card.style.viewTransitionName = "";
          saved.nextSibling?.isConnected
            ? pendingList.insertBefore(saved.card, saved.nextSibling)
            : pendingList.prepend(saved.card);
        }
        syncCounts();
      });
      notify("Moved back to pending");

      queue = queue.then(async () => {
        try {
          const res = await fetch(url, { method: "POST", headers: { accept: "application/json" }, keepalive: true });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) throw new Error(data?.msg || "Undo failed (" + res.status + ")");
          if (!saved) location.reload();
        } catch (err) {
          transition(() => {
            saved?.card.remove();
            nextLi?.isConnected ? decidedList.insertBefore(li, nextLi) : decidedList.prepend(li);
            syncCounts();
          });
          notify(err.message || "Undo failed", true);
        }
      });
    }
  });
})();`;

// ---------- public ----------

async function workPage(env: Env): Promise<string> {
  const cards = await approved(env);
  if (!cards.length) return layout("Work", `<p class="muted">Nothing here yet.</p>`);

  const skillCounts = new Map<string, number>();
  for (const c of cards) for (const s of c.skills) skillCounts.set(s, (skillCounts.get(s) ?? 0) + 1);

  const grouped = skillsTaxonomy.categories
    .map((cat) => {
      const items = cat.skills
        .map((s) => [s, skillCounts.get(s) ?? 0] as const)
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const total = items.reduce((sum, [, n]) => sum + n, 0);
      return { name: cat.name, items, total };
    })
    .filter((g) => g.items.length > 0)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  const stack = grouped
    .map((g) => `<p><strong>${esc(g.name)}</strong> ${g.items.map(([n, c]) => `<span class="chip">${esc(n)}${c > 1 ? ` ×${c}` : ""}</span>`).join(" ")}</p>`)
    .join("");

  const byMonth = new Map<string, Card[]>();
  for (const c of cards) {
    const m = c.date.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), c]);
  }
  const timeline = [...byMonth].map(([m, cs]) => `<h2>${monthName(m)}</h2>\n${cs.map((c) => `<article class="card">${cardBody(c, false)}</article>`).join("\n")}`).join("\n");

  return layout("Work", `<p class="muted">Things I've been building, exploring, and learning across my AI sessions.</p>
<section class="stack">${stack}</section>
${timeline}`);
}

// ---------- markdown ----------

async function markdownPage(req: Request, url: URL, env: Env): Promise<Response> {
  const rendered = wantsHtml(req, url);
  // For HTML, fetch the file without the browser's If-None-Match / If-Modified-Since:
  // those validate the raw file, and a 304 would keep a cached plain-text copy on screen.
  const res = await env.ASSETS.fetch(rendered ? new Request(url.origin + url.pathname) : req);
  if (!res.ok || !rendered) {
    const out = new Response(res.body, res);
    if (res.ok) {
      // Plain text so browsers show ?raw inline instead of downloading it.
      out.headers.set("content-type", "text/plain; charset=utf-8");
      out.headers.set("x-content-type-options", "nosniff");
    }
    out.headers.append("vary", "Accept");
    return out;
  }
  const page = renderMarkdown(await res.text(), url.pathname);
  const body = `<article class="prose">${page.html}</article>
${await backlinks(env, url)}<p class="muted raw"><a href="${esc(url.pathname)}?raw">View as markdown</a></p>`;
  return new Response(req.method === "HEAD" ? null : document(page.title, body, { description: page.description, crumb: crumb(url.pathname), note: true }), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", vary: "Accept", "x-rendered": "markdown" },
  });
}

// "Linked from": the other files that link here, as listed in files.json by `bun run index`.
type Listed = { title: string; path: string; backlinks?: { title: string; path: string }[] };
async function backlinks(env: Env, url: URL): Promise<string> {
  try {
    const res = await env.ASSETS.fetch(new Request(url.origin + "/files.json"));
    if (!res.ok) return "";
    const folders = (await res.json()) as { files: Listed[] }[];
    const path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const links = folders.flatMap((f) => f.files).find((f) => f.path === path)?.backlinks ?? [];
    if (!links.length) return "";
    return `<nav class="backlinks" aria-label="Linked from"><h2>Linked from</h2><ul>${
      links.map((l) => `<li><a href="/${esc(l.path)}">${esc(l.title)}</a></li>`).join("")}</ul></nav>
`;
  } catch {
    return "";
  }
}

// zack.md / startups / posthog-first-1000-users.md, each part a link but the last.
const SEP = `<span class="sep">/</span>`;
function crumb(path: string): string {
  const parts = decodeURIComponent(path).split("/").filter(Boolean);
  const file = parts.pop() ?? "";
  // A skill's file sits one folder deeper, and that folder has no page of its own.
  const [folder, ...rest] = parts;
  return `<a href="/">zack.md</a>${SEP}${folder ? `<a href="/${esc(folder)}/">${esc(folder)}</a>${SEP}` : ""}${
    rest.map((p) => `${esc(p)}${SEP}`).join("")}<span class="here" aria-current="page">${esc(file)}</span>`;
}

// ---------- html ----------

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
  const skillChips = c.skills.length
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

function layout(title: string, body: string, noindex = false): string {
  return document(title, `<h1>${esc(title)}</h1>
    ${body}`, {
    noindex, description: "What Zack Novosad has been building.",
    crumb: `<a href="/">zack.md</a>${SEP}<span class="here" aria-current="page">${esc(title.toLowerCase())}</span>${SEP}`,
  });
}


function document(title: string, body: string, opts: { noindex?: boolean; description?: string; crumb: string; note?: boolean }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Zack Novosad</title>
  ${opts.noindex ? `<meta name="robots" content="noindex">` : opts.description ? `<meta name="description" content="${esc(opts.description)}">` : ""}
  <meta name="color-scheme" content="light dark">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
  ${opts.noindex ? "" : `<script type="module" src="${SCRIPT}"></script>\n  ${SPECULATION}`}
</head>
<body>
  <nav class="bar" aria-label="Breadcrumb"><span>${opts.crumb}</span><span class="links"><a href="https://x.com/zcknvsd" rel="me">X</a><a href="https://www.linkedin.com/in/zack-novosad/" rel="me">LinkedIn</a></span></nav>
  <main class="${opts.note ? "note" : "plainpage"}">
    ${body}
  </main>
</body>
</html>`;
}


function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function redirect(to: string, cookie?: string): Response {
  const h = new Headers({ location: to });
  if (cookie) h.set("set-cookie", cookie);
  return new Response(null, { status: 303, headers: h });
}
