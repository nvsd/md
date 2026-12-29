// Backfills and incrementally syncs lifetime GitHub commit, pull request, and
// noise-filtered line-count stats into the Stats SQLite Durable Object, then
// writes the aggregated totals to public/stats.json for `bun run index`.
//
// Usage:
//   GITHUB_TOKEN=... STATS_INGEST_SECRET=... bun scripts/commit-stats.mjs
//   GITHUB_TOKEN=... STATS_INGEST_SECRET=... bun scripts/commit-stats.mjs --backfill
//
// Optional environment variables:
//   STATS_ENDPOINT       Worker origin (default: https://zack.md)
//   STATS_INGEST_SECRET  Bearer token for /api/stats/cursor and /api/stats/ingest.
//                        When omitted, runs locally and writes public/stats.json directly.
//   EXTRA_EMAILS         Comma-separated extra git author emails to include in direct commits.
//   GITHUB_API           REST API base (default: https://api.github.com)
//   GITHUB_GRAPHQL       GraphQL endpoint (default: https://api.github.com/graphql)
//   STATS_OUT            Output directory for stats.json (default: public/)
//
// Privacy: only hashed repo IDs, timestamps, language names, and numeric totals
// leave this script. Repo names, commit messages, and PR titles are never
// stored or logged.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sumFilteredFiles } from "../src/noise.ts";

const API = (process.env.GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
const GRAPHQL = process.env.GITHUB_GRAPHQL || `${API}/graphql`;
const TOKEN = process.env.GITHUB_TOKEN;
const STATS_ENDPOINT = (process.env.STATS_ENDPOINT || "https://zack.md").replace(/\/+$/, "");
const STATS_SECRET = process.env.STATS_INGEST_SECRET || "";
const ROOT = new URL("..", import.meta.url).pathname;
const OUT = process.env.STATS_OUT || join(ROOT, "public");
const FORCE_BACKFILL = process.argv.includes("--backfill") || process.env.BACKFILL === "1";
const EXTRA_EMAILS = (process.env.EXTRA_EMAILS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const BATCH_SIZE = 200;
const OVERLAP_MS = 5 * 60 * 1000; // 5-minute cursor overlap for clock skew; dedup makes it idempotent

if (!TOKEN) {
  console.error("Set GITHUB_TOKEN.");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hashRepo = (fullName) => createHash("sha256").update(fullName.toLowerCase()).digest("hex").slice(0, 16);
const n = (x) => Number(x || 0).toLocaleString("en-US");

// ---------- GitHub API helpers ----------

async function ghRest(path) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(path.startsWith("http") ? path : API + path, {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "commit-stats",
      },
    });
    if ((res.status === 403 || res.status === 429) && attempt < 5) {
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
      const wait = res.headers.get("retry-after")
        ? Number(res.headers.get("retry-after")) * 1000
        : reset && res.headers.get("x-ratelimit-remaining") === "0"
          ? reset - Date.now() + 1500
          : 5000 * (attempt + 1);
      if (wait > 0 && wait < 3_600_000) {
        await sleep(wait);
        continue;
      }
    }
    if (res.status >= 500 && attempt < 4) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (!res.ok) return { status: res.status, body: null };
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
}

async function ghGraphql(query, variables = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(GRAPHQL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "user-agent": "commit-stats",
      },
      body: JSON.stringify({ query, variables }),
    });
    if ((res.status === 403 || res.status === 429) && attempt < 5) {
      const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
      const wait = res.headers.get("retry-after")
        ? Number(res.headers.get("retry-after")) * 1000
        : reset
          ? Math.max(2000, reset - Date.now() + 1500)
          : 5000 * (attempt + 1);
      if (wait > 0 && wait < 3_600_000) {
        await sleep(wait);
        continue;
      }
    }
    if (res.status >= 500 && attempt < 4) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      throw new Error(`GraphQL HTTP ${res.status}`);
    }
    if (json.errors?.length) {
      const rateLimited = json.errors.some((e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message || ""));
      if (rateLimited && attempt < 5) {
        await sleep(30_000);
        continue;
      }
      // Some partial errors (e.g. an inaccessible org repo) still return usable data.
      if (!json.data) {
        throw new Error(`GraphQL error: ${json.errors[0].message}`);
      }
    }
    const rl = json.data?.rateLimit;
    if (rl && rl.remaining < 100 && rl.resetAt) {
      const wait = Math.max(1000, Date.parse(rl.resetAt) - Date.now() + 1500);
      if (wait < 3_600_000) {
        console.log(`GraphQL rate limit low (${rl.remaining}); pausing ${Math.ceil(wait / 1000)}s...`);
        await sleep(wait);
      }
    }
    return json.data;
  }
}

// ---------- Ledger transport (Durable Object or local in-memory fallback) ----------

const localPrs = new Map();
const localCommits = new Map();

async function getRemoteCursor() {
  if (!STATS_SECRET) return null;
  const res = await fetch(`${STATS_ENDPOINT}/api/stats/cursor`, {
    headers: { authorization: `Bearer ${STATS_SECRET}` },
  });
  if (!res.ok) throw new Error(`Failed to fetch cursor (${res.status})`);
  return await res.json();
}

async function flushBatch(batch, wantSummary = false) {
  for (const pr of batch.prs || []) localPrs.set(pr.id, pr);
  for (const c of batch.commits || []) localCommits.set(c.sha, c);

  if (!STATS_SECRET) return null;
  const url = `${STATS_ENDPOINT}/api/stats/ingest${wantSummary ? "?summary=1" : ""}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${STATS_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(batch),
    });
    if (res.status >= 500 && attempt < 3) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`Ingest failed (${res.status})`);
    return await res.json();
  }
}

const prBuffer = [];
const commitBuffer = [];
const pruneBuffer = [];
let totalPrsProcessed = 0;
let totalDirectCommitsProcessed = 0;

async function queuePr(record) {
  prBuffer.push(record);
  totalPrsProcessed++;
  if (prBuffer.length >= BATCH_SIZE) {
    const batch = prBuffer.splice(0, prBuffer.length);
    await flushBatch({ prs: batch });
  }
}

async function queueCommit(record) {
  commitBuffer.push(record);
  totalDirectCommitsProcessed++;
  if (commitBuffer.length >= BATCH_SIZE) {
    const batch = commitBuffer.splice(0, commitBuffer.length);
    await flushBatch({ commits: batch });
  }
}

async function queuePruneSha(sha) {
  pruneBuffer.push(sha);
  if (pruneBuffer.length >= BATCH_SIZE) {
    const pruneCommitShas = pruneBuffer.splice(0, pruneBuffer.length);
    await flushBatch({ pruneCommitShas });
  }
}

async function flushPending() {
  if (prBuffer.length || commitBuffer.length || pruneBuffer.length) {
    const prs = prBuffer.splice(0, prBuffer.length);
    const commits = commitBuffer.splice(0, commitBuffer.length);
    const pruneCommitShas = pruneBuffer.splice(0, pruneBuffer.length);
    await flushBatch({ prs, commits, pruneCommitShas });
  }
}

// ---------- Step 1: Identity & cursor ----------

const viewerData = await ghGraphql(`
  query {
    viewer { login id createdAt }
    rateLimit { remaining resetAt cost }
  }
`);
const login = viewerData.viewer?.login;
const userId = viewerData.viewer?.id;
const createdAt = viewerData.viewer?.createdAt || "2015-01-01T00:00:00Z";
if (!login || !userId) {
  console.error("The token can't read its own account.");
  process.exit(1);
}

const emailsRes = await ghRest("/user/emails");
const allEmails = new Set(EXTRA_EMAILS);
if (Array.isArray(emailsRes.body)) {
  for (const e of emailsRes.body) {
    if (e?.email && e.verified) allEmails.add(e.email.toLowerCase());
  }
}

const runStartedAt = new Date().toISOString();
const cursorState = await getRemoteCursor();
const isBackfill = FORCE_BACKFILL || !cursorState?.cursor;
const sinceIso = isBackfill
  ? null
  : new Date(Math.max(0, Date.parse(cursorState.cursor) - OVERLAP_MS)).toISOString();
const sourceTag = isBackfill ? "backfill" : "sync";

console.log(
  `Mode: ${isBackfill ? "backfill" : `incremental since ${sinceIso}`} (${STATS_SECRET ? "Durable Object ledger" : "local only"}).`,
);

// ---------- Step 2: Merged Pull Requests (pre-squash commits + filtered file diffs) ----------

const PR_SEARCH_QUERY = `
  query($q: String!, $after: String) {
    rateLimit { remaining resetAt cost }
    search(query: $q, type: ISSUE, first: 50, after: $after) {
      issueCount
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          id
          mergedAt
          commits { totalCount }
          repository {
            nameWithOwner
            primaryLanguage { name }
          }
          files(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes { path additions deletions }
          }
        }
      }
    }
  }
`;

const PR_MORE_FILES_QUERY = `
  query($id: ID!, $after: String!) {
    rateLimit { remaining resetAt cost }
    node(id: $id) {
      ... on PullRequest {
        files(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { path additions deletions }
        }
      }
    }
  }
`;

async function fetchRemainingPrFiles(prId, startCursor) {
  const extra = [];
  let cursor = startCursor;
  while (cursor) {
    const data = await ghGraphql(PR_MORE_FILES_QUERY, { id: prId, after: cursor });
    const conn = data.node?.files;
    if (!conn) break;
    if (Array.isArray(conn.nodes)) extra.push(...conn.nodes);
    cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  }
  return extra;
}

async function fetchPrWindow(startIso, endIso) {
  const q = `type:pr is:merged author:${login} merged:${startIso}..${endIso}`;
  const firstPage = await ghGraphql(PR_SEARCH_QUERY, { q, after: null });
  const search = firstPage.search;
  if (!search || search.issueCount === 0) return;

  // GitHub Search caps results at 1,000 per query. Split the time window if near the cap.
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (search.issueCount > 950 && endMs - startMs > 3_600_000) {
    const midMs = Math.floor((startMs + endMs) / 2);
    const midIso = new Date(midMs).toISOString();
    const nextIso = new Date(midMs + 1000).toISOString();
    await fetchPrWindow(startIso, midIso);
    await fetchPrWindow(nextIso, endIso);
    return;
  }

  let page = search;
  while (page) {
    for (const pr of page.nodes || []) {
      if (!pr?.id || !pr.mergedAt || !pr.repository?.nameWithOwner) continue;
      const files = [...(pr.files?.nodes || [])];
      if (pr.files?.pageInfo?.hasNextPage && pr.files.pageInfo.endCursor) {
        files.push(...(await fetchRemainingPrFiles(pr.id, pr.files.pageInfo.endCursor)));
      }
      const { additions, deletions } = sumFilteredFiles(files);
      await queuePr({
        id: pr.id,
        repoHash: hashRepo(pr.repository.nameWithOwner),
        mergedAt: pr.mergedAt,
        commits: Math.max(1, pr.commits?.totalCount || 1),
        additions,
        deletions,
        language: pr.repository.primaryLanguage?.name || null,
        source: sourceTag,
      });
    }
    if (!page.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break;
    const next = await ghGraphql(PR_SEARCH_QUERY, { q, after: page.pageInfo.endCursor });
    page = next.search;
  }
}

if (isBackfill) {
  // Walk year-by-year from account creation to now (splitting automatically if any year > 950 PRs).
  const startYear = new Date(createdAt).getUTCFullYear();
  const endYear = new Date(runStartedAt).getUTCFullYear();
  for (let y = startYear; y <= endYear; y++) {
    const from = `${y}-01-01T00:00:00Z`;
    const to = y === endYear ? runStartedAt : `${y}-12-31T23:59:59Z`;
    await fetchPrWindow(from, to);
  }
} else {
  await fetchPrWindow(sinceIso, runStartedAt);
}
await flushPending();
console.log(`Merged PRs processed: ${n(totalPrsProcessed)}.`);

// ---------- Step 3: Direct commits (default-branch commits not part of a merged PR) ----------

const REPOS_QUERY = `
  query($after: String) {
    rateLimit { remaining resetAt cost }
    viewer {
      repositories(
        first: 100
        after: $after
        affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
        ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo { hasNextPage endCursor }
        nodes {
          nameWithOwner
          isFork
          isEmpty
          createdAt
          pushedAt
          primaryLanguage { name }
        }
      }
    }
  }
`;

const HISTORY_QUERY = `
  query($owner: String!, $name: String!, $first: Int!, $after: String, $since: GitTimestamp, $author: CommitAuthor) {
    rateLimit { remaining resetAt cost }
    repository(owner: $owner, name: $name) {
      defaultBranchRef {
        target {
          ... on Commit {
            history(first: $first, after: $after, since: $since, author: $author) {
              pageInfo { hasNextPage endCursor }
              nodes {
                oid
                message
                committedDate
                additions
                deletions
                parents(first: 2) { totalCount }
                associatedPullRequests(first: 5) {
                  nodes {
                    merged
                    author { login }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// Commits can reach the default branch days after they were made, so look back over the homepage's whole window.
const directSinceIso = sinceIso && new Date(Math.min(Date.parse(sinceIso), Date.parse(runStartedAt) - 8 * 86_400_000)).toISOString();

const repos = [];
let repoCursor = null;
while (true) {
  const data = await ghGraphql(REPOS_QUERY, { after: repoCursor });
  const conn = data.viewer?.repositories;
  if (!conn) break;
  let reachedCutoff = false;
  for (const r of conn.nodes || []) {
    if (!r?.nameWithOwner || r.isEmpty || r.isFork) continue;
    if (directSinceIso && r.pushedAt && r.pushedAt < directSinceIso) {
      reachedCutoff = true;
      break;
    }
    repos.push(r);
  }
  if (reachedCutoff || !conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
  repoCursor = conn.pageInfo.endCursor;
}

const authorFilters = [{ id: userId }];
if (EXTRA_EMAILS.length) {
  authorFilters.push({ emails: EXTRA_EMAILS });
}

// History older than its repository came from another one, and the ledger already has the pull requests
// merged there. So a squashed pull request in it would count twice. Where pull requests were merged with
// a merge commit, their own commits sit in the history too and can't be told apart, so none of it counts.
const isSquash = (message) => /^[^\n]*\(#\d+\)\s*(\n|$)/.test(message || "");
const isPullMerge = (message) => /^Merge pull request #\d+/.test(message || "");
function importedShas(commits, createdAt) {
  const before = commits.filter((c) => createdAt && c.committedDate < createdAt);
  const mixed = before.some((c) => isPullMerge(c.message));
  return new Set(before.filter((c) => mixed || isSquash(c.message)).map((c) => c.oid));
}

// The same commit can sit in several repositories, so decide only once all of them are read: a commit from
// one of your merged pull requests never counts, and one skipped as imported still counts where it was made.
const candidates = new Map();
const inPullRequests = new Set();
const importedOnly = new Set();

for (const repo of repos) {
  const [owner, name] = repo.nameWithOwner.split("/");
  const repoHash = hashRepo(repo.nameWithOwner);
  const language = repo.primaryLanguage?.name || null;
  const seenInRepo = new Set();

  const history = [];
  for (const author of authorFilters) {
    let histCursor = null;
    let size = 100;
    while (true) {
      let data;
      try {
        data = await ghGraphql(HISTORY_QUERY, {
          owner,
          name,
          first: size,
          after: histCursor,
          since: directSinceIso,
          author,
        });
      } catch {
        // GitHub gives up on a page whose commits are very large, so ask for fewer at a time.
        if (size > 5) {
          size = Math.ceil(size / 4);
          continue;
        }
        console.warn("One repository's history could not be read to the end.");
        break;
      }
      const hist = data.repository?.defaultBranchRef?.target?.history;
      if (!hist) break;
      size = Math.min(100, size * 2);

      for (const c of hist.nodes || []) {
        if (!c?.oid || seenInRepo.has(c.oid)) continue;
        seenInRepo.add(c.oid);
        history.push(c);
      }

      if (!hist.pageInfo?.hasNextPage || !hist.pageInfo.endCursor) break;
      histCursor = hist.pageInfo.endCursor;
    }
  }

  const imported = importedShas(history, repo.createdAt);
  for (const c of history) {
    // Skip merge commits (2+ parents)
    if ((c.parents?.totalCount || 0) > 1) continue;

    // Skip commits already counted via a merged PR authored by this user (and prune any stray webhook row)
    const inOwnMergedPr = (c.associatedPullRequests?.nodes || []).some(
      (p) => p?.merged && p.author?.login?.toLowerCase() === login.toLowerCase(),
    );
    if (inOwnMergedPr) inPullRequests.add(c.oid);
    else if (imported.has(c.oid)) importedOnly.add(c.oid);
    else if (!candidates.has(c.oid)) candidates.set(c.oid, { c, owner, name, repoHash, language });
  }
}

for (const sha of inPullRequests) await queuePruneSha(sha);
for (const sha of importedOnly) if (!candidates.has(sha)) await queuePruneSha(sha);
for (const [sha, { c, owner, name, repoHash, language }] of candidates) {
  if (inPullRequests.has(sha)) continue;
  let additions = Number(c.additions) || 0;
  let deletions = Number(c.deletions) || 0;

  // Fetch per-file diff to filter out lockfiles/generated noise on non-trivial direct commits.
  if (additions + deletions > 200) {
    const detail = await ghRest(`/repos/${owner}/${name}/commits/${c.oid}`);
    if (Array.isArray(detail.body?.files)) {
      const filtered = sumFilteredFiles(
        detail.body.files.map((f) => ({
          path: f.filename || "",
          additions: f.additions || 0,
          deletions: f.deletions || 0,
        })),
      );
      additions = filtered.additions;
      deletions = filtered.deletions;
    }
  }

  await queueCommit({
    sha,
    repoHash,
    committedAt: c.committedDate,
    additions,
    deletions,
    language,
    source: sourceTag,
  });
}

await flushPending();
console.log(`Direct commits processed across ${n(repos.length)} repositories: ${n(totalDirectCommitsProcessed)}.`);

// ---------- Step 4: PR extras (opened, open, reviewed, issues) in one GraphQL call ----------

const startYear = new Date(createdAt).getUTCFullYear();
const thisYear = new Date(runStartedAt).getUTCFullYear();
const yearsToQuery = isBackfill
  ? Array.from({ length: thisYear - startYear + 1 }, (_, i) => startYear + i)
  : [thisYear];

const yearAliases = yearsToQuery
  .map((y) => `y${y}: search(query: "type:pr author:${login} created:${y}-01-01..${y}-12-31", type: ISSUE, first: 1) { issueCount }`)
  .join("\n");

const extrasData = await ghGraphql(`
  query {
    opened: search(query: "type:pr author:${login}", type: ISSUE, first: 1) { issueCount }
    open: search(query: "type:pr author:${login} is:open", type: ISSUE, first: 1) { issueCount }
    reviewed: search(query: "type:pr reviewed-by:${login} -author:${login}", type: ISSUE, first: 1) { issueCount }
    issues: search(query: "type:issue author:${login}", type: ISSUE, first: 1) { issueCount }
    ${yearAliases}
  }
`);

const openedByYear = {};
for (const y of yearsToQuery) {
  const count = extrasData[`y${y}`]?.issueCount ?? 0;
  if (count > 0) openedByYear[String(y)] = count;
}

const prExtras = {
  opened: extrasData.opened?.issueCount ?? 0,
  open: extrasData.open?.issueCount ?? 0,
  reviewed: extrasData.reviewed?.issueCount ?? 0,
  issues: extrasData.issues?.issueCount ?? 0,
  openedByYear,
};

// ---------- Step 5: Advance cursor and write public/stats.json ----------

function buildLocalSummary() {
  const yearMap = new Map();
  const prMergedByYear = new Map();
  const repoSet = new Set();
  const weekSet = new Set();
  const repoLang = new Map();

  const weekOf = (iso) => {
    const d = new Date(Date.parse(iso));
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    return Math.floor(d.getTime() / 1000);
  };

  for (const pr of localPrs.values()) {
    const year = new Date(Date.parse(pr.mergedAt)).getUTCFullYear();
    repoSet.add(pr.repoHash);
    weekSet.add(weekOf(pr.mergedAt));
    if (pr.language && !repoLang.has(pr.repoHash)) repoLang.set(pr.repoHash, pr.language);
    prMergedByYear.set(year, (prMergedByYear.get(year) || 0) + 1);
    const cur = yearMap.get(year) || { year, commits: 0, additions: 0, deletions: 0 };
    cur.commits += pr.commits;
    cur.additions += pr.additions;
    cur.deletions += pr.deletions;
    yearMap.set(year, cur);
  }

  for (const c of localCommits.values()) {
    const year = new Date(Date.parse(c.committedAt)).getUTCFullYear();
    repoSet.add(c.repoHash);
    weekSet.add(weekOf(c.committedAt));
    if (c.language && !repoLang.has(c.repoHash)) repoLang.set(c.repoHash, c.language);
    const cur = yearMap.get(year) || { year, commits: 0, additions: 0, deletions: 0 };
    cur.commits += 1;
    cur.additions += c.additions;
    cur.deletions += c.deletions;
    yearMap.set(year, cur);
  }

  const years = [...yearMap.values()].sort((a, b) => a.year - b.year);
  let commits = 0;
  let additions = 0;
  let deletions = 0;
  for (const y of years) {
    commits += y.commits;
    additions += y.additions;
    deletions += y.deletions;
  }

  const langCounts = new Map();
  for (const lang of repoLang.values()) langCounts.set(lang, (langCounts.get(lang) || 0) + 1);
  const languages = [...langCounts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([name, projects]) => ({ name, projects }));

  const prYearKeys = new Set([...prMergedByYear.keys(), ...Object.keys(openedByYear).map(Number)]);
  const prYears = [...prYearKeys]
    .sort((a, b) => a - b)
    .map((y) => {
      const merged = prMergedByYear.get(y) || 0;
      return { year: y, opened: Math.max(merged, openedByYear[String(y)] || 0), merged };
    });

  return {
    updated: runStartedAt.slice(0, 10),
    cursor: runStartedAt,
    totals: {
      commits,
      additions,
      deletions,
      net: additions - deletions,
      projects: repoSet.size,
      activeWeeks: weekSet.size,
      firstYear: years[0]?.year ?? null,
    },
    years,
    languages,
    pullRequests: {
      totals: {
        opened: Math.max(localPrs.size, prExtras.opened),
        merged: localPrs.size,
        open: prExtras.open,
        reviewed: prExtras.reviewed,
        issues: prExtras.issues,
      },
      years: prYears,
    },
    coverage: {
      source: "ledger",
      prs: localPrs.size,
      directCommits: localCommits.size,
      backfilledAt: isBackfill ? runStartedAt : null,
    },
  };
}

let summary;
if (STATS_SECRET) {
  const finalRes = await flushBatch(
    {
      cursor: runStartedAt,
      backfillComplete: isBackfill,
      prExtras,
    },
    true,
  );
  summary = finalRes.summary;
} else {
  summary = buildLocalSummary();
}

writeFileSync(join(OUT, "stats.json"), JSON.stringify(summary, null, 2) + "\n");

console.log(
  `Totals: ${n(summary.totals.commits)} commits, ${n(summary.pullRequests.totals.merged)} merged PRs, ` +
    `+${n(summary.totals.additions)} / -${n(summary.totals.deletions)} across ${n(summary.totals.projects)} projects ` +
    `(ledger: ${n(summary.coverage.prs)} PRs, ${n(summary.coverage.directCommits)} direct commits).`,
);
