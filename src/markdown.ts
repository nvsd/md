// Renders the site's .md files as HTML for browsers. Agents, curl and
// anything else that doesn't ask for text/html still get the raw file.
import { Marked } from "marked";
import { acceptQuality, esc, estimateTokens, isoDate, splitFrontMatter } from "./shared";

export { estimateTokens, splitFrontMatter };

type Source = { title?: string; url?: string; author?: string; publisher?: string };
type Meta = {
  title?: string; description?: string; date?: string; updated?: string;
  source?: Source; sources?: Source[]; labels?: string[];
};

const marked = new Marked({ gfm: true });
const str = (v: unknown): string | undefined => isoDate(v) || undefined;

// Browsers send Accept: text/html; fetch(), curl and most agents don't.
// Clients that ask for text/markdown get raw Markdown unless they rank text/html higher.
export function wantsMarkdown(req: Request): boolean {
  const accept = req.headers.get("accept") ?? "";
  const md = acceptQuality(accept, "text/markdown");
  return md > 0 && md >= acceptQuality(accept, "text/html");
}

export function wantsHtml(req: Request, url: URL): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (url.searchParams.has("raw") || wantsMarkdown(req)) return false;
  return (req.headers.get("accept") ?? "").includes("text/html");
}

export function renderMarkdown(text: string, path: string, host = ""): { title: string; description?: string; html: string } {
  const { meta, body } = splitFrontMatter<Meta>(text);
  const h1 = body.match(/^#\s+(.+)$/m)?.[1];
  const title = str(meta.title) ?? (h1 ? h1.replace(/[*_`]/g, "") : path.split("/").pop()!);
  const content = marked.parse(body, { async: false }) as string;
  // Dates, source and labels go under the title; add a title only when the body has no h1.
  const info = metaLine(meta, host);
  const end = content.indexOf("</h1>");
  const html = end >= 0
    ? content.slice(0, end + 5) + info + content.slice(end + 5)
    : `<h1>${esc(title)}</h1>${info}${content}`;
  return { title, description: str(meta.description), html };
}

function isSelf(url: string, host: string): boolean {
  if (!host) return false;
  try {
    return new URL(url).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

function metaLine(meta: Meta, host: string): string {
  const parts: string[] = [];
  const date = isoDate(meta.date);
  const updated = isoDate(meta.updated);
  if (date) parts.push(`<time datetime="${esc(date)}">${esc(date)}</time>`);
  if (updated && updated !== date) parts.push(`updated <time datetime="${esc(updated)}">${esc(updated)}</time>`);
  const src = meta.source;
  const srcUrl = src && typeof src === "object" ? str(src.url) : undefined;
  if (srcUrl && isHttpUrl(srcUrl) && !isSelf(srcUrl, host)) {
    parts.push(`source: <a href="${esc(srcUrl)}">${esc(str(src.title) ?? srcUrl)}</a>`);
  }
  const labels = Array.isArray(meta.labels) ? meta.labels.filter((l): l is string => typeof l === "string") : [];
  if (!parts.length && !labels.length) return "";
  return `<div class="meta">${parts.length ? `<p>${parts.join(" · ")}</p>` : ""}${
    labels.length ? `<p class="tags">${labels.map((l) => `<a href="${esc(labelHref(l))}">${esc(l)}</a>`).join("")}</p>` : ""}</div>`;
}

// A domain label is its folder. Every other label has a page under /labels/, built by `bun run index`.
function labelHref(label: string): string {
  return label.startsWith("domain/") ? `/${label.slice(7)}/` : `/labels/${label}/`;
}
