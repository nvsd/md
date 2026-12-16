// Renders the site's .md files as HTML for browsers. Agents, curl and
// anything else that doesn't ask for text/html still get the raw file.
import { Marked } from "marked";
import { parse as parseYaml } from "yaml";

type Source = { title?: string; url?: string; author?: string; publisher?: string };
type Meta = {
  title?: string; description?: string; date?: string; updated?: string;
  source?: Source; sources?: Source[]; labels?: string[];
};

const marked = new Marked({ gfm: true });

// Browsers send Accept: text/html; fetch(), curl and most agents don't.
export function wantsHtml(req: Request, url: URL): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (url.searchParams.has("raw")) return false;
  return (req.headers.get("accept") ?? "").includes("text/html");
}

export function splitFrontMatter(text: string): { meta: Meta; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: text };
  let meta: Meta = {};
  try {
    const parsed = parseYaml(m[1]);
    if (parsed && typeof parsed === "object") meta = parsed as Meta;
  } catch {
    // Malformed front matter: render the body anyway.
  }
  return { meta, body: text.slice(m[0].length) };
}

export function renderMarkdown(text: string, path: string): { title: string; description?: string; html: string } {
  const { meta, body } = splitFrontMatter(text);
  const h1 = body.match(/^#\s+(.+)$/m)?.[1];
  const title = str(meta.title) ?? (h1 ? h1.replace(/[*_`]/g, "") : path.split("/").pop()!);
  const content = marked.parse(body, { async: false }) as string;
  // Dates, source and labels go under the title; add a title only when the body has no h1.
  const info = metaLine(meta);
  const end = content.indexOf("</h1>");
  const html = end >= 0
    ? content.slice(0, end + 5) + info + content.slice(end + 5)
    : `<h1>${esc(title)}</h1>${info}${content}`;
  return { title, description: str(meta.description), html };
}

function metaLine(meta: Meta): string {
  const parts: string[] = [];
  const date = str(meta.date);
  const updated = str(meta.updated);
  if (date) parts.push(`<time datetime="${esc(date)}">${esc(date)}</time>`);
  if (updated && updated !== date) parts.push(`updated <time datetime="${esc(updated)}">${esc(updated)}</time>`);
  const src = meta.source;
  if (src && typeof src === "object" && str(src.url) && !isSelf(src.url!)) {
    parts.push(`source: <a href="${esc(src.url!)}">${esc(str(src.title) ?? src.url!)}</a>`);
  }
  const labels = Array.isArray(meta.labels) ? meta.labels.filter((l) => typeof l === "string") : [];
  if (!parts.length && !labels.length) return "";
  return `<div class="meta">${parts.length ? `<p>${parts.join(" · ")}</p>` : ""}${
    labels.length ? `<p>${labels.map((l) => `<a class="chip" href="${esc(labelHref(l))}">${esc(l)}</a>`).join(" ")}</p>` : ""}</div>`;
}

// A domain label is its folder. Every other label has a page under /labels/, built by `bun run index`.
function labelHref(label: string): string {
  return label.startsWith("domain/") ? `/${label.slice(7)}/` : `/labels/${label}/`;
}

function isSelf(url: string): boolean {
  return /^https:\/\/zack\.md\//.test(url);
}

function str(v: unknown): string | undefined {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return typeof v === "string" && v.trim() ? v : undefined;
}

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
