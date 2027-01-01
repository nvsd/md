// Spots curl, HTTPie, and Wget, which get text instead of a page.
import { acceptQuality } from "./shared";

const TERMINAL_UA = /\b(?:curl|httpie|wget)\//i;

export function isTerminalClient(req: Request): boolean {
  if (!TERMINAL_UA.test(req.headers.get("user-agent") ?? "")) return false;
  const accept = req.headers.get("accept") ?? "";
  const plain = acceptQuality(accept, "text/plain");
  const html = acceptQuality(accept, "text/html");
  const md = acceptQuality(accept, "text/markdown");
  return !(html > 0 && html >= plain) && !(md > 0 && md >= plain);
}
