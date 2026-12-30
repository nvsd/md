// Shared runtime-agnostic constants, types, helpers, and HTML chrome.
// Uses only `yaml` so both build scripts (`scripts/*.mjs`) and the Worker (`src/*.ts`) can import it.
import { parse as parseYaml } from "yaml";
import { esc } from "./esc";
import type { Lane } from "./timeline";

export { esc };

export type SiteLink = {
  label: string;
  url: string;
};

export type SiteProject = {
  name: string;
  url: string;
};

export type SiteConfig = {
  name: string;
  host: string;
  origin: string;
  description: string;
  links: SiteLink[];
  building?: SiteProject[];
  lanes: Lane[];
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

const LOGOS: Record<string, string> = {
  x: "M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z",
  linkedin: "M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 0 1-2.063-2.065 2.064 2.064 0 1 1 2.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z",
};

export function navBar(crumbs: string, site: SiteConfig, canonical = ""): string {
  // The link to the page you're on is marked, so a phone can drop it and give the breadcrumb room.
  const here = (path: string) => (canonical.replace(/\/$/, "").endsWith(path) ? ` aria-current="page"` : "");
  const internal = [
    `<a href="/build-log"${here("/build-log")}>build-log</a>`,
    `<a href="/curiosity/">curiosity</a>`,
    ...(site.hasStats ? [`<a href="/metadata"${here("/metadata")}>metadata</a>`] : []),
  ];
  // Known profiles show their own logo, drawn in the text color; anything else stays a word.
  const external = site.links.map((l) => {
    const logo = LOGOS[l.label.toLowerCase()];
    return logo
      ? `<a class="logo" href="${esc(l.url)}" rel="me" title="${esc(l.label)}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${logo}"/></svg><span class="visually-hidden">${esc(l.label)}</span></a>`
      : `<a href="${esc(l.url)}" rel="me">${esc(l.label)}</a>`;
  });
  // Every file and the search live in one dialog on the homepage, so elsewhere this goes there and opens it.
  const files = `<a class="logo" href="/#files" data-files title="Files and search"><svg class="find" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="7" cy="7" r="4.6"/><path d="M10.5 10.5 14 14"/></svg><span class="visually-hidden">Files and search</span></a>`;
  const all = [...internal, files, ...external];
  const linksHtml = `<span class="links">${all.join("")}</span>`;
  return `<nav class="bar" aria-label="Breadcrumb"><span>${crumbs}</span>${linksHtml}</nav>`;
}

export function searchForm(opts?: { query?: string; folder?: string; host?: string; close?: boolean }): string {
  const valueAttr = opts?.query ? ` value="${esc(opts.query)}"` : "";
  const folderInput = opts?.folder ? `<input type="hidden" name="folder" value="${esc(opts.folder)}">` : "";
  const host = opts?.host ?? "this site";
  const hint = opts?.close
    ? `<button class="search-kbd" type="button" data-close aria-label="Close">esc</button>`
    : `<kbd class="search-kbd" aria-hidden="true">/</kbd>`;
  return `<form class="search" action="/search" method="get" role="search" toolname="search_notes" tooldescription="Search notes, agent rules, and skills on ${esc(host)} by keyword and optional folder."><label class="visually-hidden" for="q">Search</label><input id="q" name="q" type="search"${valueAttr} placeholder="Search notes..." autocomplete="off" toolparamdescription="Keywords to search for.">${folderInput}${hint}</form>`;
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
