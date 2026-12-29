// Durable append-only ledger for GitHub commit, pull request, and line-count
// stats, backed by a single SQLite Durable Object.
//
// Privacy: only hashed repo identifiers, timestamps, language names, and
// numeric totals are stored. Repo names, commit messages, and PR titles never
// enter this Durable Object.
import { DurableObject } from "cloudflare:workers";

export type RecordSource = "backfill" | "sync" | "webhook";

export interface PrRecord {
  id: string;
  repoHash: string;
  mergedAt: string; // ISO-8601 timestamp
  commits: number; // pre-squash commit count on the PR
  additions: number; // noise-filtered additions
  deletions: number; // noise-filtered deletions
  language?: string | null;
  source?: RecordSource;
}

export interface DirectCommitRecord {
  sha: string;
  repoHash: string;
  committedAt: string; // ISO-8601 timestamp
  additions: number; // noise-filtered additions
  deletions: number; // noise-filtered deletions
  language?: string | null;
  source?: RecordSource;
}

export interface PrExtras {
  opened?: number;
  open?: number;
  reviewed?: number;
  issues?: number;
  openedByYear?: Record<string, number>;
}

export interface IngestBatch {
  prs?: PrRecord[];
  commits?: DirectCommitRecord[];
  pruneCommitShas?: string[];
  cursor?: string;
  backfillComplete?: boolean;
  prExtras?: PrExtras;
}

export interface CursorState {
  cursor: string | null;
  backfilledAt: string | null;
  counts: { prs: number; directCommits: number };
}

export interface StatsSummary {
  updated: string;
  cursor: string | null;
  totals: {
    commits: number;
    additions: number;
    deletions: number;
    net: number;
    projects: number;
    activeWeeks: number;
    firstYear: number | null;
  };
  years: { year: number; commits: number; additions: number; deletions: number }[];
  languages: { name: string; projects: number }[];
  pullRequests: {
    totals: {
      opened: number;
      merged: number;
      open: number;
      reviewed: number;
      issues: number;
    };
    years: { year: number; opened: number; merged: number }[];
  };
  coverage: {
    source: "ledger";
    prs: number;
    directCommits: number;
    backfilledAt: string | null;
  };
}

export interface WeeklyPoint {
  week: number; // Sunday 00:00 UTC unix seconds
  commits: number;
  prs: number;
  additions: number;
  deletions: number;
}

export interface HourPoint {
  repo: string; // repo hash
  hour: string; // UTC, like 2026-01-31T09
  commits: number;
  prs: number;
  additions: number;
  deletions: number;
}

export interface PresenceState {
  online: boolean;
  status: string;
  activity: string | null;
  lastShippedAt: string | null;
  lastLanguage: string | null;
  until: string | null;
}

export interface StatsDashboard {
  summary: StatsSummary;
  weekly: WeeklyPoint[];
  hourly: HourPoint[];
  presence: PresenceState;
}

export function dateParts(iso: string): { year: number; week: number } {
  const ms = Date.parse(iso);
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  const year = d.getUTCFullYear();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay()); // Sunday 00:00 UTC
  return { year, week: Math.floor(d.getTime() / 1000) };
}

export class Stats extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS prs (
          id TEXT PRIMARY KEY,
          repo_hash TEXT NOT NULL,
          year INTEGER NOT NULL,
          week INTEGER NOT NULL,
          merged_at TEXT NOT NULL,
          commits INTEGER NOT NULL,
          additions INTEGER NOT NULL,
          deletions INTEGER NOT NULL,
          language TEXT,
          source TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS commits (
          sha TEXT PRIMARY KEY,
          repo_hash TEXT NOT NULL,
          year INTEGER NOT NULL,
          week INTEGER NOT NULL,
          committed_at TEXT NOT NULL,
          additions INTEGER NOT NULL,
          deletions INTEGER NOT NULL,
          language TEXT,
          source TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_prs_year ON prs (year);
        CREATE INDEX IF NOT EXISTS idx_commits_year ON commits (year);
      `);
    });
  }

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
    return rows[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  cursor(): CursorState {
    const prs = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM prs").one().n;
    const directCommits = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM commits").one().n;
    return {
      cursor: this.getMeta("cursor"),
      backfilledAt: this.getMeta("backfilled_at"),
      counts: { prs, directCommits },
    };
  }

  query(sql: string, params: unknown[] = []): { rows: Record<string, unknown>[]; rowsRead: number; rowsWritten: number } {
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    const rows = cursor.toArray() as Record<string, unknown>[];
    return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
  }

  ingest(batch: IngestBatch): { insertedPrs: number; insertedCommits: number; cursor: string | null } {
    let insertedPrs = 0;
    let insertedCommits = 0;

    if (batch.prs?.length) {
      for (const pr of batch.prs) {
        if (!pr.id || !pr.repoHash || !pr.mergedAt) continue;
        const { year, week } = dateParts(pr.mergedAt);
        const commits = Math.max(1, Math.trunc(Number(pr.commits) || 1));
        const additions = Math.max(0, Math.trunc(Number(pr.additions) || 0));
        const deletions = Math.max(0, Math.trunc(Number(pr.deletions) || 0));
        const source = pr.source ?? "sync";
        const language = pr.language || null;

        const existing = this.ctx.storage.sql
          .exec<{ source: string }>("SELECT source FROM prs WHERE id = ?", pr.id)
          .toArray()[0];

        if (!existing) {
          this.ctx.storage.sql.exec(
            `INSERT INTO prs (id, repo_hash, year, week, merged_at, commits, additions, deletions, language, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            pr.id,
            pr.repoHash,
            year,
            week,
            pr.mergedAt,
            commits,
            additions,
            deletions,
            language,
            source,
          );
          insertedPrs++;
        } else if (source !== "webhook") {
          // Sync/backfill has full per-file filtering, so it can refine an earlier webhook row.
          this.ctx.storage.sql.exec(
            `UPDATE prs
             SET commits = MAX(commits, ?), additions = ?, deletions = ?, language = COALESCE(?, language), source = ?
             WHERE id = ?`,
            commits,
            additions,
            deletions,
            language,
            source,
            pr.id,
          );
        }
      }
    }

    if (batch.commits?.length) {
      for (const c of batch.commits) {
        if (!c.sha || !c.repoHash || !c.committedAt) continue;
        const { year, week } = dateParts(c.committedAt);
        const additions = Math.max(0, Math.trunc(Number(c.additions) || 0));
        const deletions = Math.max(0, Math.trunc(Number(c.deletions) || 0));
        const source = c.source ?? "sync";
        const language = c.language || null;

        const existing = this.ctx.storage.sql
          .exec<{ source: string }>("SELECT source FROM commits WHERE sha = ?", c.sha)
          .toArray()[0];

        if (!existing) {
          this.ctx.storage.sql.exec(
            `INSERT INTO commits (sha, repo_hash, year, week, committed_at, additions, deletions, language, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            c.sha,
            c.repoHash,
            year,
            week,
            c.committedAt,
            additions,
            deletions,
            language,
            source,
          );
          insertedCommits++;
        } else if (source !== "webhook" && existing.source === "webhook") {
          this.ctx.storage.sql.exec(
            `UPDATE commits
             SET additions = ?, deletions = ?, language = COALESCE(?, language), source = ?
             WHERE sha = ?`,
            additions,
            deletions,
            language,
            source,
            c.sha,
          );
        }
      }
    }

    if (batch.pruneCommitShas?.length) {
      for (const sha of batch.pruneCommitShas) {
        if (!sha) continue;
        this.ctx.storage.sql.exec("DELETE FROM commits WHERE sha = ?", sha);
      }
    }

    if (batch.cursor) {
      const current = this.getMeta("cursor");
      if (!current || batch.cursor > current) {
        this.setMeta("cursor", batch.cursor);
      }
    }
    if (batch.backfillComplete) {
      this.setMeta("backfilled_at", new Date().toISOString());
    }
    if (batch.prExtras) {
      const prevRaw = this.getMeta("pr_extras");
      const prev: PrExtras = prevRaw ? (JSON.parse(prevRaw) as PrExtras) : {};
      const merged: PrExtras = {
        opened: Math.max(prev.opened ?? 0, batch.prExtras.opened ?? 0),
        open: batch.prExtras.open ?? prev.open ?? 0,
        reviewed: Math.max(prev.reviewed ?? 0, batch.prExtras.reviewed ?? 0),
        issues: Math.max(prev.issues ?? 0, batch.prExtras.issues ?? 0),
        openedByYear: { ...(prev.openedByYear ?? {}), ...(batch.prExtras.openedByYear ?? {}) },
      };
      this.setMeta("pr_extras", JSON.stringify(merged));
    }

    this.setMeta("updated", new Date().toISOString().slice(0, 10));
    return { insertedPrs, insertedCommits, cursor: this.getMeta("cursor") };
  }

  summary(): StatsSummary {
    const yearMap = new Map<number, { year: number; commits: number; additions: number; deletions: number }>();
    const prMergedByYear = new Map<number, number>();

    const prYearRows = this.ctx.storage.sql
      .exec<{ year: number; merged: number; commits: number; additions: number; deletions: number }>(
        `SELECT year, COUNT(*) AS merged, SUM(commits) AS commits, SUM(additions) AS additions, SUM(deletions) AS deletions
         FROM prs GROUP BY year`,
      )
      .toArray();

    let prCount = 0;
    for (const row of prYearRows) {
      prCount += row.merged;
      prMergedByYear.set(row.year, row.merged);
      yearMap.set(row.year, {
        year: row.year,
        commits: row.commits ?? 0,
        additions: row.additions ?? 0,
        deletions: row.deletions ?? 0,
      });
    }

    const commitYearRows = this.ctx.storage.sql
      .exec<{ year: number; commits: number; additions: number; deletions: number }>(
        `SELECT year, COUNT(*) AS commits, SUM(additions) AS additions, SUM(deletions) AS deletions
         FROM commits GROUP BY year`,
      )
      .toArray();

    let directCommits = 0;
    for (const row of commitYearRows) {
      directCommits += row.commits;
      const cur = yearMap.get(row.year) ?? { year: row.year, commits: 0, additions: 0, deletions: 0 };
      cur.commits += row.commits ?? 0;
      cur.additions += row.additions ?? 0;
      cur.deletions += row.deletions ?? 0;
      yearMap.set(row.year, cur);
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

    const projects = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
           SELECT repo_hash FROM prs
           UNION
           SELECT repo_hash FROM commits
         )`,
      )
      .one().n;

    const activeWeeks = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
           SELECT week FROM prs
           UNION
           SELECT week FROM commits
         )`,
      )
      .one().n;

    const languages = this.ctx.storage.sql
      .exec<{ name: string; projects: number }>(
        `SELECT language AS name, COUNT(*) AS projects FROM (
           SELECT repo_hash, MAX(language) AS language FROM (
             SELECT repo_hash, language FROM prs WHERE language IS NOT NULL
             UNION ALL
             SELECT repo_hash, language FROM commits WHERE language IS NOT NULL
           ) GROUP BY repo_hash
         ) WHERE language IS NOT NULL
         GROUP BY language
         ORDER BY projects DESC, name ASC
         LIMIT 8`,
      )
      .toArray();

    const extrasRaw = this.getMeta("pr_extras");
    const extras: PrExtras = extrasRaw ? (JSON.parse(extrasRaw) as PrExtras) : {};
    const openedByYear = extras.openedByYear ?? {};
    const prYearKeys = new Set<number>([
      ...prMergedByYear.keys(),
      ...Object.keys(openedByYear).map(Number).filter(Number.isFinite),
    ]);
    const prYears = [...prYearKeys]
      .sort((a, b) => a - b)
      .map((y) => {
        const merged = prMergedByYear.get(y) ?? 0;
        const opened = Math.max(merged, openedByYear[String(y)] ?? 0);
        return { year: y, opened, merged };
      });

    return {
      updated: this.getMeta("updated") ?? new Date().toISOString().slice(0, 10),
      cursor: this.getMeta("cursor"),
      totals: {
        commits,
        additions,
        deletions,
        net: additions - deletions,
        projects,
        activeWeeks,
        firstYear: years[0]?.year ?? null,
      },
      years,
      languages,
      pullRequests: {
        totals: {
          opened: Math.max(prCount, extras.opened ?? 0),
          merged: prCount,
          open: extras.open ?? 0,
          reviewed: extras.reviewed ?? 0,
          issues: extras.issues ?? 0,
        },
        years: prYears,
      },
      coverage: {
        source: "ledger",
        prs: prCount,
        directCommits,
        backfilledAt: this.getMeta("backfilled_at"),
      },
    };
  }

  weekly(limit = 26): WeeklyPoint[] {
    const map = new Map<number, WeeklyPoint>();
    const prRows = this.ctx.storage.sql
      .exec<{ week: number; prs: number; commits: number; additions: number; deletions: number }>(
        `SELECT week, COUNT(*) AS prs, SUM(commits) AS commits, SUM(additions) AS additions, SUM(deletions) AS deletions
         FROM prs GROUP BY week`,
      )
      .toArray();
    for (const r of prRows) {
      map.set(r.week, {
        week: r.week,
        commits: r.commits ?? 0,
        prs: r.prs ?? 0,
        additions: r.additions ?? 0,
        deletions: r.deletions ?? 0,
      });
    }
    const cRows = this.ctx.storage.sql
      .exec<{ week: number; commits: number; additions: number; deletions: number }>(
        `SELECT week, COUNT(*) AS commits, SUM(additions) AS additions, SUM(deletions) AS deletions
         FROM commits GROUP BY week`,
      )
      .toArray();
    for (const r of cRows) {
      const cur = map.get(r.week) ?? { week: r.week, commits: 0, prs: 0, additions: 0, deletions: 0 };
      cur.commits += r.commits ?? 0;
      cur.additions += r.additions ?? 0;
      cur.deletions += r.deletions ?? 0;
      map.set(r.week, cur);
    }
    const sorted = [...map.values()].sort((a, b) => a.week - b.week);
    return sorted.slice(-Math.max(1, Math.min(104, limit)));
  }

  // Commits, merged pull requests, and lines per repository and hour. A pull request's commits count when it merged.
  hourly(days = 8): HourPoint[] {
    const since = Date.now() - days * 86_400_000;
    const { week } = dateParts(new Date(since).toISOString());
    return this.ctx.storage.sql
      .exec<HourPoint & Record<string, SqlStorageValue>>(
        `SELECT repo_hash AS repo, hour, SUM(commits) AS commits, SUM(prs) AS prs, SUM(additions) AS additions, SUM(deletions) AS deletions
         FROM (
           SELECT repo_hash, strftime('%Y-%m-%dT%H', merged_at) AS hour, commits, 1 AS prs, additions, deletions FROM prs WHERE week >= ?
           UNION ALL
           SELECT repo_hash, strftime('%Y-%m-%dT%H', committed_at), 1, 0, additions, deletions FROM commits WHERE week >= ?
         )
         WHERE hour >= ? GROUP BY repo_hash, hour ORDER BY hour`,
        week, week, new Date(since).toISOString().slice(0, 13),
      )
      .toArray();
  }

  presence(): PresenceState {
    const latestPr = this.ctx.storage.sql
      .exec<{ ts: string; language: string | null }>(
        `SELECT merged_at AS ts, language FROM prs ORDER BY merged_at DESC LIMIT 1`,
      )
      .toArray()[0];
    const latestCommit = this.ctx.storage.sql
      .exec<{ ts: string; language: string | null }>(
        `SELECT committed_at AS ts, language FROM commits ORDER BY committed_at DESC LIMIT 1`,
      )
      .toArray()[0];

    const latest = !latestPr ? latestCommit
      : !latestCommit ? latestPr
      : latestPr.ts >= latestCommit.ts ? latestPr : latestCommit;
    const lastShippedAt = latest?.ts ?? null;
    const lastLanguage = latest?.language ?? null;

    let explicit: { status?: string; activity?: string | null; until?: string | null } | null = null;
    try {
      const raw = this.getMeta("presence");
      if (raw) explicit = JSON.parse(raw);
    } catch {}

    const now = Date.now();
    const untilMs = explicit?.until ? Date.parse(explicit.until) : 0;
    const hasActiveExplicit = Boolean(explicit && explicit.status !== "offline" && Number.isFinite(untilMs) && untilMs > now);
    const shippedMs = lastShippedAt ? Date.parse(lastShippedAt) : 0;
    const recentlyShipped = Boolean(Number.isFinite(shippedMs) && now - shippedMs <= 30 * 60_000);

    const online = hasActiveExplicit || (explicit?.status !== "offline" && recentlyShipped);
    return {
      online,
      status: hasActiveExplicit ? (explicit?.status || "online") : online ? "coding" : "offline",
      activity: hasActiveExplicit ? (explicit?.activity ?? null) : null,
      lastShippedAt,
      lastLanguage,
      until: hasActiveExplicit ? (explicit?.until ?? null) : null,
    };
  }

  setPresence(input: { status?: string; activity?: string; ttlSeconds?: number }): PresenceState {
    const status = typeof input.status === "string" && input.status.trim() ? input.status.trim().slice(0, 32) : "online";
    if (status === "offline") {
      this.setMeta("presence", JSON.stringify({ status: "offline", activity: null, until: null }));
      return this.presence();
    }
    const ttl = Math.max(60, Math.min(14_400, Number(input.ttlSeconds) || 900));
    const until = new Date(Date.now() + ttl * 1000).toISOString();
    const activity = typeof input.activity === "string" && input.activity.trim() ? input.activity.trim().slice(0, 80) : null;
    this.setMeta("presence", JSON.stringify({ status, activity, until }));
    return this.presence();
  }

  dashboard(weeks = 26): StatsDashboard {
    return {
      summary: this.summary(),
      weekly: this.weekly(weeks),
      hourly: this.hourly(),
      presence: this.presence(),
    };
  }
}
