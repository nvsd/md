// Patterns that must never appear in a published card. Shared by
// aggregator/check.ts and the review page in src/worker.ts.
export const BLOCK: [string, RegExp][] = [
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ["phone", /\+?\d[\d\s().-]{8,}\d/],
  ["secret-like", /\b(sk|pk|ghp|gho|xox[bp]|AKIA)[-_A-Za-z0-9]{10,}/],
  ["long token", /\b[A-Za-z0-9_-]{32,}\b/],
  ["SECRET_NAME", /\b[A-Z][A-Z0-9]*_(KEY|SECRET|TOKEN|PASSWORD|CODE)\b/],
  ["home path", /(\/Users\/|\/home\/|~\/)\S+/],
  ["url", /https?:\/\/\S+/],
  ["commit sha", /\b[0-9a-f]{7,40}\b/],
  ["PR/issue ref", /(#\d{2,}|\bPR\s*\d+|\b[A-Z]{2,5}-\d+\b)/],
  ["money", /[$€£]\s?\d/],
  ["ip", /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ["session id", /session_[A-Za-z0-9]+/],
];

const SKIP = new Set(["id", "date", "updated", "started_at", "ended_at"]);

function scanValue(path: string, val: unknown, hits: string[]) {
  if (typeof val === "string") {
    for (const [name, re] of BLOCK) {
      const m = val.match(re);
      if (m) hits.push(`${path}: ${name} ("${m[0].slice(0, 40)}")`);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) scanValue(path, item, hits);
    return;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (SKIP.has(k)) continue;
      scanValue(path ? `${path}.${k}` : k, v, hits);
    }
  }
}

export function scanCard(card: Record<string, unknown>): string[] {
  const hits: string[] = [];
  scanValue("", card, hits);
  return hits;
}
