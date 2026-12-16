// zack.md Worker. Static files come from public/; this handles:
//   /login, /logout       password sign-in for the site owner
//   /review               pending session cards from the private worklog repo,
//                         with Approve and Reject (a bare-bones pull request)
//   /work                 public page of approved cards
// Approved cards are copied into KV, so the public page never reads the
// private repository.
import { scanCard } from "../aggregator/privacy";

interface Env {
  ASSETS: Fetcher;
  WORK: KVNamespace;
  ADMIN_PASSWORD: string;
  SESSION_SECRET: string;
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

const COOKIE = "zmd_session";
const SESSION_DAYS = 30;
const APPROVED_KEY = "approved"; // one JSON array of approved cards, newest first

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/login") return req.method === "POST" ? login(req, env) : html(loginPage());
      if (path === "/logout") return logout();
      if (path === "/work") return html(await workPage(env));
      if (path === "/review" || path.startsWith("/review/")) {
        if (!(await signedIn(req, env))) return redirect("/login");
        if (req.method === "POST") return decide(path, req, env);
        return html(await reviewPage(env, url.searchParams.get("msg")));
      }
      return env.ASSETS.fetch(req);
    } catch (err) {
      console.error(err);
      return html(layout("Error", `<p>Something went wrong. Check the Worker logs.</p>`), 500);
    }
  },
} satisfies ExportedHandler<Env>;

// ---------- auth ----------

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]!);
}

// Compares via HMAC so timing does not leak how much of the input matched.
async function safeEqual(secret: string, a: string, b: string): Promise<boolean> {
  return (await hmac(secret, a)) === (await hmac(secret, b));
}

async function signedIn(req: Request, env: Env): Promise<boolean> {
  const raw = req.headers.get("cookie")?.match(new RegExp(`${COOKIE}=([^;]+)`))?.[1];
  if (!raw) return false;
  const [exp, sig] = raw.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(env.SESSION_SECRET, sig, await hmac(env.SESSION_SECRET, `owner:${exp}`));
}

async function login(req: Request, env: Env): Promise<Response> {
  const form = await req.formData();
  const password = String(form.get("password") ?? "");
  if (!env.ADMIN_PASSWORD || !(await safeEqual(env.SESSION_SECRET, password, env.ADMIN_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 750));
    return html(loginPage("Wrong password."), 401);
  }
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  const value = `${exp}.${await hmac(env.SESSION_SECRET, `owner:${exp}`)}`;
  return redirect("/review", `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`);
}

function logout(): Response {
  return redirect("/", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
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
<p class="muted"><a href="/work">Public page</a> · <a href="/logout">Sign out</a></p>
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
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Zack Novosad</title>
  ${noindex ? `<meta name="robots" content="noindex">` : `<meta name="description" content="What Zack Novosad has been building.">`}
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main>
    <h1><a href="/">Zack Novosad</a> / ${esc(title.toLowerCase())}</h1>
    ${body}
  </main>
</body>
</html>`;
}

function loginPage(error?: string): string {
  return layout("Sign in", `${error ? `<p class="warn">${esc(error)}</p>` : ""}
<form method="post" action="/login" class="login">
  <label>Password <input type="password" name="password" autocomplete="current-password" required autofocus></label>
  <button>Sign in</button>
</form>`, true);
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
