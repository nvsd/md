// zack.md Worker. Static files come from public/; this handles:
//   /review   pending session cards from the private worklog repo, with
//             Approve and Reject (a bare-bones pull request). Behind
//             Cloudflare Access; the Worker also verifies the Access token.
//   /work     public page of approved cards
//   *.md      rendered as HTML for browsers; raw for everyone else (or ?raw)
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { scanCard } from "../aggregator/privacy";
import { renderMarkdown, wantsHtml } from "./markdown";

interface Env {
  ASSETS: Fetcher;
  WORK: KVNamespace;
  ACCESS_TEAM_DOMAIN: string; // e.g. team.cloudflareaccess.com
  ACCESS_AUD: string; // Application Audience tag of the Access app for /review
  GITHUB_TOKEN: string; // fine-grained, read-only Contents on the worklog repo
  WORKLOG_REPO?: string; // default nvsd/worklog
  GITHUB_API?: string; // default https://api.github.com (override for local testing)
}

type Card = {
  id: string; date: string; updated?: string; project: string; title: string; summary: string;
  kind: string; built: string[]; libraries: string[]; tools: string[]; skills: string[];
  languages: string[]; highlights: string[];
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



export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/work") return html(await workPage(env));
      if (MOVED[path]) return new Response(null, { status: 301, headers: { location: MOVED[path] + url.search } });
      if (path === "/review" || path.startsWith("/review/")) {
        if (!(await accessVerified(req, env))) return new Response("Forbidden", { status: 403 });
        if (req.method === "POST") return decide(path, req, env);
        return html(await reviewPage(env, url.searchParams.get("msg")));
      }
      if (path.endsWith(".md")) return markdownPage(req, url, env);
      return env.ASSETS.fetch(req);
    } catch (err) {
      console.error(err);
      return html(layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`), 500);
    }
  },
} satisfies ExportedHandler<Env>;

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

async function cardPaths(env: Env): Promise<Map<string, string>> {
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

async function readCard(env: Env, path: string): Promise<Card> {
  const res = await gh(env, `/contents/${path}?ref=main`, "application/vnd.github.raw+json");
  if (!res.ok) throw new Error(`GitHub file: ${res.status}`);
  return (await res.json()) as Card;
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

async function decide(path: string, req: Request, env: Env): Promise<Response> {
  const m = path.match(/^\/review\/([0-9a-f]{12})\/(approve|reject|undo)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const [, id, action] = m;
  let list = await approved(env);

  if (action === "undo") {
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list.filter((c) => c.id !== id)));
    await env.WORK.delete(`d:${id}`);
    return redirect("/review?msg=Moved+back+to+pending");
  }

  if (action === "approve") {
    const p = (await cardPaths(env)).get(id);
    if (!p) return redirect("/review?msg=Card+not+found");
    const card = await readCard(env, p);
    const hits = scanCard(card);
    if (hits.length) return redirect(`/review?msg=${encodeURIComponent(`Not approved, looks private: ${hits[0]}`)}`);
    list = [card, ...list.filter((c) => c.id !== id)].sort((a, b) => b.date.localeCompare(a.date));
    await env.WORK.put(APPROVED_KEY, JSON.stringify(list));
  }
  await env.WORK.put(`d:${id}`, "", { metadata: { d: action === "approve" ? "approved" : "rejected" } });
  return redirect(`/review?msg=${action === "approve" ? "Approved" : "Rejected"}`);
}

async function reviewPage(env: Env, msg: string | null): Promise<string> {
  const [paths, done, live] = await Promise.all([cardPaths(env), decisions(env), approved(env)]);
  const pending = [...paths].filter(([id]) => !done.has(id));
  const cards = await Promise.all(pending.map(([, p]) => readCard(env, p)));
  cards.sort((a, b) => b.date.localeCompare(a.date));

  const pendingHtml = cards.length
    ? cards.map((c) => {
        const hits = scanCard(c);
        return `<article class="card">
  ${cardBody(c)}
  ${hits.length ? `<p class="warn">Looks private: ${esc(hits.join("; "))}</p>` : ""}
  <div class="actions">
    <form method="post" action="/review/${c.id}/approve"><button ${hits.length ? "disabled" : ""}>Approve</button></form>
    <form method="post" action="/review/${c.id}/reject"><button class="secondary">Reject</button></form>
  </div>
</article>`;
      }).join("\n")
    : `<p class="muted">Nothing waiting.</p>`;

  const rejected = [...done].filter(([, d]) => d === "rejected").map(([id]) => id);
  const decidedHtml = [...live.map((c) => ({ id: c.id, label: `${c.date} · ${c.title}`, state: "approved" })),
    ...rejected.map((id) => ({ id, label: id, state: "rejected" }))]
    .map((d) => `<li><span class="muted">${d.state}</span> ${esc(d.label)} <form method="post" action="/review/${d.id}/undo" class="inline"><button class="link">undo</button></form></li>`)
    .join("");

  return layout("Review", `
<p class="muted"><a href="/work">Public page</a> · <a href="/cdn-cgi/access/logout">Sign out</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<h2>Pending (${cards.length})</h2>
${pendingHtml}
${decidedHtml ? `<details><summary>Decided (${live.length + rejected.length})</summary><ul class="plain">${decidedHtml}</ul></details>` : ""}`, true);
}

// ---------- public ----------

async function workPage(env: Env): Promise<string> {
  const cards = await approved(env);
  if (!cards.length) return layout("Work", `<p class="muted">Nothing here yet.</p>`);

  const count = (key: "libraries" | "tools" | "skills" | "languages") => {
    const m = new Map<string, number>();
    for (const c of cards) for (const x of c[key]) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const stack = (["languages", "libraries", "tools", "skills"] as const)
    .map((k) => { const items = count(k); return items.length ? `<p><strong>${k}</strong> ${items.map(([n, c]) => `<span class="chip">${esc(n)}${c > 1 ? ` ×${c}` : ""}</span>`).join(" ")}</p>` : ""; })
    .join("");

  const byMonth = new Map<string, Card[]>();
  for (const c of cards) {
    const m = c.date.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), c]);
  }
  const timeline = [...byMonth].map(([m, cs]) => `<h2>${monthName(m)}</h2>\n${cs.map((c) => `<article class="card">${cardBody(c)}</article>`).join("\n")}`).join("\n");

  return layout("Work", `<p class="muted">What I've been building, distilled from my sessions with Claude.</p>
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
  return new Response(req.method === "HEAD" ? null : document(page.title, body, { description: page.description, crumb: crumb(url.pathname) }), {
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

function crumb(path: string): string {
  const dir = path.split("/").slice(1, -1)[0];
  return `<a href="/">Zack Novosad</a>${dir ? ` / <a href="/${esc(dir)}/">${esc(dir)}</a>` : ""}`;
}

// ---------- html ----------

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

function layout(title: string, body: string, noindex = false): string {
  return document(title, `<h1><a href="/">Zack Novosad</a> / ${esc(title.toLowerCase())}</h1>
    ${body}`, { noindex, description: "What Zack Novosad has been building." });
}

function document(title: string, body: string, opts: { noindex?: boolean; description?: string; crumb?: string } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Zack Novosad</title>
  ${opts.noindex ? `<meta name="robots" content="noindex">` : opts.description ? `<meta name="description" content="${esc(opts.description)}">` : ""}
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main>
    ${opts.crumb ? `<nav class="crumb">${opts.crumb}</nav>` : ""}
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
