// Shared runtime-agnostic constants, types, helpers, and HTML chrome.
// Uses only `yaml` so both build scripts (`scripts/*.mjs`) and the Worker (`src/*.ts`) can import it.
import { parse as parseYaml } from "yaml";

export type SiteLink = {
  label: string;
  url: string;
};

export type SiteConfig = {
  name: string;
  host: string;
  origin: string;
  description: string;
  links: SiteLink[];
  hasVoice: boolean;
  hasStats: boolean;
};

export const CONTENT_SIGNAL = "ai-train=yes, search=yes, ai-input=yes";

// Hovering or pressing a link starts loading the page behind it, so clicks land on a finished page.
// Never /review (behind a sign-in), /search, /api/*, feeds, or a link with a query, like ?raw.
const SPEC_WHERE = {
  and: [
    { href_matches: "/*" },
    { not: { href_matches: "/review*" } },
    { not: { href_matches: "/search*" } },
    { not: { href_matches: "/api/*" } },
    { not: { href_matches: "/feed.*" } },
    { not: { href_matches: "/*\\?*" } },
  ],
};
export const SPECULATION = `<script type="speculationrules">${JSON.stringify({
  prerender: [{ where: SPEC_WHERE, eagerness: "moderate" }],
  prefetch: [{ where: SPEC_WHERE, eagerness: "moderate" }],
})}</script>`;

export type ListedFile = {
  title: string;
  path: string;
  date: string;
  updated: string;
  labels: string[];
  backlinks?: { title: string; path: string }[];
};

export type ListedFolder = {
  name: string;
  about: string;
  files: ListedFile[];
};

export type PageOptions = {
  site: SiteConfig;
  title: string;
  description?: string;
  canonical: string;
  crumbs: string;
  body: string;
  script: string;
  style?: string;
  mainClass?: string;
  noindex?: boolean;
  alternateMd?: string;
  extraHead?: string;
};

const ESC_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}

export function isoDate(v: unknown): string {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v === "string") return v.trim();
  return "";
}

export function splitFrontMatter<T = Record<string, unknown>>(text: string): { meta: T; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {} as T, body: text };
  let meta = {} as T;
  try {
    const parsed = parseYaml(m[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      meta = parsed as T;
    }
  } catch {
    // Malformed front matter: keep empty meta and return the body anyway.
  }
  return { meta, body: text.slice(m[0].length) };
}

export function normFolder(s: string): string {
  return s.trim().replace(/^\/+|\/+$/g, "");
}

// Returns raw (non-deduplicated) lowercase alphanumeric tokens so callers can
// compute term frequencies directly or deduplicate/filter by length for highlighting.
export function tokenize(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function acceptQuality(accept: string, type: string): number {
  const target = type.toLowerCase();
  for (const part of accept.split(",")) {
    const [media, ...params] = part.trim().toLowerCase().split(";").map((s) => s.trim());
    if (media !== target) continue;
    const qParam = params.find((p) => p.startsWith("q="));
    if (!qParam) return 1;
    const q = Number.parseFloat(qParam.slice(2));
    return Number.isFinite(q) ? Math.max(0, Math.min(1, q)) : 0;
  }
  return 0;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// ---------- shared HTML chrome ----------

export const SEP = `<span class="sep">/</span>`;

export function crumbUp(href: string, text: string): string {
  return `<a href="${esc(href)}">${esc(text)}</a>${SEP}`;
}

export function crumbHere(text: string, trailingSep = false): string {
  return `<span class="here" aria-current="page">${esc(text)}</span>${trailingSep ? SEP : ""}`;
}

export function navBar(crumbs: string, site: SiteConfig, canonical = ""): string {
  // The link to the page you're on is marked, so a phone can drop it and give the breadcrumb room.
  const here = (path: string) => (canonical.replace(/\/$/, "").endsWith(path) ? ` aria-current="page"` : "");
  const internal = [
    `<a href="/work"${here("/work")}>Work</a>`,
    ...(site.hasStats ? [`<a href="/stats"${here("/stats")}>Stats</a>`] : []),
  ];
  const external = site.links.map((l) => `<a href="${esc(l.url)}" rel="me">${esc(l.label)}</a>`);
  const all = [...internal, ...external];
  const linksHtml = all.length ? `<span class="links">${all.join("")}</span>` : "";
  return `<nav class="bar" aria-label="Breadcrumb"><span>${crumbs}</span>${linksHtml}</nav>`;
}

export function searchForm(opts?: { query?: string; folder?: string; host?: string }): string {
  const valueAttr = opts?.query ? ` value="${esc(opts.query)}"` : "";
  const folderInput = opts?.folder ? `<input type="hidden" name="folder" value="${esc(opts.folder)}">` : "";
  const host = opts?.host ?? "this site";
  return `<form class="search" action="/search" method="get" role="search" toolname="search_notes" tooldescription="Search notes, agent rules, and skills on ${esc(host)} by keyword and optional folder."><label class="visually-hidden" for="q">Search</label><input id="q" name="q" type="search"${valueAttr} placeholder="Search notes..." autocomplete="off" toolparamdescription="Keywords to search for.">${folderInput}<kbd class="search-kbd" aria-hidden="true">/</kbd></form>`;
}

export function renderPage(opts: PageOptions): string {
  const extra = opts.extraHead ? opts.extraHead.trim() : "";
  const head: string[] = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="text-scale" content="scale">`,
    `<title>${esc(opts.title)}</title>`,
  ];
  if (opts.noindex) {
    head.push(`<meta name="robots" content="noindex">`);
  } else if (opts.description) {
    head.push(`<meta name="description" content="${esc(opts.description)}">`);
  }
  head.push(
    `<link rel="canonical" href="${esc(opts.canonical)}">`,
    `<meta name="color-scheme" content="light dark">`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<link rel="alternate" type="text/markdown" href="${esc(opts.alternateMd ?? "/llms.txt")}">`,
    `<link rel="alternate" type="application/atom+xml" title="${esc(opts.site.name)}" href="/feed.xml">`,
    `<link rel="stylesheet" href="${esc(opts.style ?? "/style.css")}">`,
  );
  if (!opts.noindex) {
    if (!extra.includes("og:title")) {
      head.push(`<meta property="og:title" content="${esc(opts.title)}">`);
    }
    if (opts.description && !extra.includes("og:description")) {
      head.push(`<meta property="og:description" content="${esc(opts.description)}">`);
    }
    head.push(SPECULATION);
  }
  if (opts.script) head.push(`<script type="module" src="${esc(opts.script)}"></script>`);
  if (extra) head.push(extra);
  const mainAttr = opts.mainClass ? ` class="${esc(opts.mainClass)}"` : "";
  return `<!doctype html><html lang="en"><head>${head.join("")}</head><body><a class="skip" href="#main">Skip to content</a>${navBar(opts.crumbs, opts.site, opts.canonical)}<main id="main"${mainAttr}>${opts.body}</main></body></html>`;
}
