// Which clients want Markdown and which want a page.
import { acceptQuality } from "./shared";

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
