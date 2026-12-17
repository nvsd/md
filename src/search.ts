// Lightweight BM25-style keyword search and 404 path recovery.
import { normFolder, tokenize } from "./shared";

export type SearchDoc = {
  path: string; folder: string; title: string; description: string;
  date: string; updated: string; labels: string[]; text: string;
};

export type SearchHit = {
  path: string; folder: string; title: string; date: string; updated: string;
  labels: string[]; score: number; snippet: string;
};

const K1 = 1.2;
const B = 0.75;
const SNIPPET_LEN = 160;

function editAtMostOne(a: string, b: string): boolean {
  const dl = Math.abs(a.length - b.length);
  if (dl > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a.charCodeAt(i) === b.charCodeAt(j)) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function termFreq(tokens: string[], term: string): number {
  let count = 0;
  for (const tok of tokens) {
    if (tok === term) count += 1;
    else if (term.length >= 2 && tok.startsWith(term)) count += 0.7;
    else if (term.length >= 4 && tok.includes(term)) count += 0.45;
    else if (term.length >= 4 && tok.length >= 4 && editAtMostOne(term, tok)) count += 0.35;
  }
  return count;
}

function buildSnippet(doc: SearchDoc, terms: string[]): string {
  const clean = doc.text.replace(/\s+/g, " ").trim();
  if (!clean) return doc.description.trim().slice(0, SNIPPET_LEN);

  const lower = clean.toLowerCase();
  let idx = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i !== -1 && (idx === -1 || i < idx)) idx = i;
  }
  if (idx === -1) {
    const fb = doc.description.trim() || clean;
    if (fb.length <= SNIPPET_LEN) return fb;
    const cut = fb.lastIndexOf(" ", SNIPPET_LEN);
    return (cut > 60 ? fb.slice(0, cut) : fb.slice(0, SNIPPET_LEN)).trimEnd() + "...";
  }

  let start = Math.max(0, idx - 55);
  let end = Math.min(clean.length, start + SNIPPET_LEN);
  if (end - start < SNIPPET_LEN && start > 0) start = Math.max(0, end - SNIPPET_LEN);
  const next = start > 0 ? clean.indexOf(" ", start) : -1;
  if (next !== -1 && next < idx && next - start < 24) start = next + 1;
  const prev = end < clean.length ? clean.lastIndexOf(" ", end) : -1;
  if (prev > start + 60) end = prev;
  return `${start > 0 ? "..." : ""}${clean.slice(start, end).trim()}${end < clean.length ? "..." : ""}`;
}

export function searchDocs(docs: SearchDoc[], query: string, folder?: string): SearchHit[] {
  const trimmed = query.trim().slice(0, 200);
  const terms = [...new Set(tokenize(trimmed))].slice(0, 16);
  if (!terms.length || !docs.length) return [];

  const target = folder ? normFolder(folder).toLowerCase() : "";
  const candidates = target ? docs.filter((d) => d.folder.toLowerCase() === target) : docs;
  if (!candidates.length) return [];

  const df = new Array<number>(terms.length).fill(0);
  let totalLen = 0;
  const prepared = candidates.map((doc) => {
    const textTokens = tokenize(doc.text);
    const fields: [string[], number][] = [
      [tokenize(doc.title), 5],
      [tokenize(doc.path), 4],
      [tokenize(doc.labels.join(" ")), 3.5],
      [tokenize(doc.description), 2.5],
      [textTokens, 1],
    ];
    totalLen += textTokens.length;
    const wtfs = terms.map((term, i) => {
      let wtf = 0;
      for (const [tokens, weight] of fields) wtf += weight * termFreq(tokens, term);
      if (wtf > 0) df[i]++;
      return wtf;
    });
    return { doc, dl: Math.max(1, textTokens.length), wtfs };
  });

  const n = prepared.length;
  const avgdl = Math.max(1, totalLen / n);
  const phrase = trimmed.toLowerCase();
  const hits: SearchHit[] = [];

  for (const { doc, dl, wtfs } of prepared) {
    const norm = 1 - B + B * (dl / avgdl);
    let score = 0;
    for (let i = 0; i < terms.length; i++) {
      if (wtfs[i] <= 0) continue;
      const idf = Math.log(1 + (n - df[i] + 0.5) / (df[i] + 0.5));
      score += idf * ((wtfs[i] * (K1 + 1)) / (wtfs[i] + K1 * norm));
    }
    if (score <= 0) continue;
    if (doc.title.toLowerCase().includes(phrase)) score += 3;
    else if (doc.path.toLowerCase().includes(phrase)) score += 2;
    else if (terms.length > 1) {
      if (doc.description.toLowerCase().includes(phrase)) score += 1;
      else if (doc.text.toLowerCase().includes(phrase)) score += 0.5;
    }
    hits.push({
      path: doc.path, folder: doc.folder, title: doc.title,
      date: doc.date, updated: doc.updated, labels: doc.labels,
      score: Math.round(score * 1000) / 1000, snippet: buildSnippet(doc, terms),
    });
  }
  return hits.sort((a, b) => b.score - a.score || b.updated.localeCompare(a.updated) || a.path.localeCompare(b.path));
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const stripExt = (name: string) => name.replace(/\.md$/i, "");
const slugTokens = (path: string) => new Set(tokenize(path).filter((t) => t !== "md"));

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(cur + 1, row[j - 1] + 1, prev + (ca === b.charCodeAt(j - 1) ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

export function findMovedOrSuggestion(paths: string[], requestedPath: string): { redirect?: string; suggestion?: string } {
  if (requestedPath.length > 256 || !paths.length) return {};
  let decoded = requestedPath;
  try { decoded = decodeURIComponent(requestedPath); } catch { /* Keep raw path if malformed. */ }
  const normReq = normFolder(decoded);
  if (!normReq || normReq.length > 256) return {};

  const normPaths = paths.map((p) => p.replace(/^\/+/, "")).filter(Boolean);
  const reqLower = normReq.toLowerCase();
  if (normPaths.some((p) => p.toLowerCase() === reqLower)) return {};

  const reqBase = basename(reqLower);
  const baseMatches = normPaths.filter((p) => basename(p).toLowerCase() === reqBase);
  if (baseMatches.length === 1) return { redirect: "/" + baseMatches[0] };

  const reqStem = stripExt(reqBase);
  const reqTokens = slugTokens(normReq);
  let bestPath: string | undefined;
  let bestScore = -1;

  for (const p of normPaths) {
    const pLower = p.toLowerCase();
    const pBase = basename(pLower);
    const pStem = stripExt(pBase);
    const minDist = Math.min(
      levenshtein(reqLower, pLower),
      levenshtein(reqBase, pBase),
      reqStem.length >= 2 && pStem.length >= 2 ? levenshtein(reqStem, pStem) : Infinity,
    );
    const pTokens = slugTokens(p);
    let shared = 0;
    for (const t of reqTokens) if (pTokens.has(t)) shared++;
    const overlap = reqTokens.size + pTokens.size > 0 ? (2 * shared) / (reqTokens.size + pTokens.size) : 0;

    const closeByDist = minDist <= 3 && reqStem.length >= 3;
    if (!closeByDist && !(overlap >= 0.5 && shared >= 1)) continue;
    const score = closeByDist ? (4 - minDist) * 10 + overlap : overlap;
    if (score > bestScore) { bestScore = score; bestPath = p; }
  }
  return bestPath ? { suggestion: "/" + bestPath } : {};
}
