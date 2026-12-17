// Hard blockers: real secrets and personal identifiers that should never publish.
export const BLOCK: [string, RegExp][] = [
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ["phone", /\+?\d[\d\s().-]{8,}\d/],
  ["secret-like", /\b(sk|pk|ghp|gho|xox[bp]|AKIA)[-_A-Za-z0-9]{10,}/],
  ["long token", /\b[A-Za-z0-9_-]{32,}\b/],
  ["SECRET_NAME", /\b[A-Z][A-Z0-9]*_(KEY|SECRET|TOKEN|PASSWORD|CODE)\b/],
  ["home path", /(\/Users\/|\/home\/|~\/)\S+/],
  ["ip", /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ["session id", /session_[A-Za-z0-9]+/],
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
];

// Soft warnings: things worth glancing at before swiping right, without blocking approval.
export const WARN: [string, RegExp][] = [
  ["url", /https?:\/\/\S+/],
  ["commit sha", /\b[0-9a-f]{7,40}\b/],
  ["PR/issue ref", /(#\d{2,}|\bPR\s*\d+|\b[A-Z]{2,5}-\d+\b)/],
  ["money", /[$€£]\s?\d/],
];

const SKIP = new Set(["id", "date", "updated"]);
const escRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function walkStrings(key: string, value: unknown, visit: (path: string, s: string) => void): void {
  if (typeof value === "string") {
    visit(key, value);
  } else if (Array.isArray(value)) {
    for (const item of value) walkStrings(key, item, visit);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) walkStrings(`${key}.${k}`, v, visit);
  }
}

export function parseKeywords(raw?: string): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter((s) => s.length >= 2);
}

export function scanCardDetailed(
  card: Record<string, unknown>,
  keywords: string[] = [],
): { blocks: string[]; warnings: string[] } {
  const blocks: string[] = [];
  const warnings: string[] = [];
  const kwRules: [string, RegExp][] = keywords
    .map((kw) => kw.trim())
    .filter((kw) => kw.length >= 2)
    .map((kw) => [`keyword "${kw}"`, new RegExp(`\\b${escRegex(kw)}\\b`, "i")]);

  for (const [k, v] of Object.entries(card)) {
    if (SKIP.has(k)) continue;
    walkStrings(k, v, (path, s) => {
      for (const [name, re] of BLOCK) {
        const m = s.match(re);
        if (m) blocks.push(`${path}: ${name} ("${m[0].slice(0, 40)}")`);
      }
      for (const [name, re] of [...WARN, ...kwRules]) {
        const m = s.match(re);
        if (m) warnings.push(`${path}: ${name} ("${m[0].slice(0, 40)}")`);
      }
    });
  }
  return { blocks, warnings };
}

export function scanCard(card: Record<string, unknown>): string[] {
  return scanCardDetailed(card).blocks;
}
