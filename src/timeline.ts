// The homepage timeline: one line per project, with a branch to every session, commit, and picture.
// The Worker draws it into the page, and client/timeline.ts draws it again when a filter or "more" changes
// what's on it, so both sides share this file and it must stay free of anything only one of them has.
import { esc } from "./esc";

/** `ledger` holds the hashed names of the repositories whose commits count toward this project. */
export type Lane = { name: string; color: string; repo?: string; ledger?: string[] };
export type Picture = { src: string; dark?: string; width: number; height: number; alt: string };
export type Shot = { title: string; project: string; at: string; images: Picture[] };
export type Commit = { sha: string; repo: string; at: string; title: string };
export type Session = {
  id: string; date: string; title: string; project?: string; skills?: string[];
  takeaway?: string; result?: string; summary?: string;
  source?: {
    app?: string; started_at?: string; ended_at?: string; duration_seconds?: number; active_seconds?: number;
    turns?: number; tool_calls?: number; tokens?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  };
};
/** What the ledger counted for one repository in one hour. `hour` is UTC, like 2026-01-31T09. */
export type LedgerHour = { repo: string; hour: string; commits: number; prs: number; additions: number; deletions: number };

type Base = { lane: number; title: string; time: string; sort: string };
export type Item =
  | (Base & { kind: "session"; id: string; length: string; minutes: number; app: string; text: string; tags: string[] })
  | (Base & { kind: "commit"; sha: string; href: string })
  | (Base & { kind: "pictures"; images: Picture[] });
export type Window = { hours: number; totals?: { commits: number; prs: number; additions: number; deletions: number } };
export type Day = { id: string; n: number; sessions: number; top: Item[]; rest: Item[] };
export const METRICS = { commits: "Commits", turns: "Turns", tokens: "Tokens", tools: "Tool calls" } as const;
export type Metric = keyof typeof METRICS;
/** One row per project, then one for everything else, each with a number for every hour of the window. `now` is the hour it is. */
export type Graph = { now: number; rows: Record<Metric, number[][]> };
/** `below[i]` says that line i was also worked on shortly before the oldest day shown. */
export type Timeline = { today: number; days: Day[]; below: boolean[]; total: number; window: Window; graph: Graph };
export type View = { metric: Metric; lane: number | null; more: ReadonlySet<string>; open: ReadonlySet<string> };

const ZONE = "America/Chicago";
/** Today and the six days before it. */
const DAYS_SHOWN = 7;
const SESSIONS_PER_DAY = 5;
const COMMITS_PER_DAY = 4;
/** Days without work before a line ends. */
const QUIET = 3;

// ---------- from cards, commits, and pictures to days ----------

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const timeFormat = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" });
const shortFormat = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

const dayNumber = (id: string) => Date.parse(`${id}T00:00:00Z`) / 86_400_000;
const dayId = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const shortDay = (n: number) => shortFormat.format(n * 86_400_000);
const HOUR = 3_600_000;
const hourFormat = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" });

function when(at?: string): { day: string; time: string; sort: string } | undefined {
  const ms = at ? Date.parse(at) : Number.NaN;
  return Number.isNaN(ms) ? undefined : { day: dayFormat.format(ms), time: timeFormat.format(ms), sort: new Date(ms).toISOString() };
}

function lengthOf(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return "";
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

const secondsOf = (s: Session) => s.source?.active_seconds ?? s.source?.duration_seconds ?? 0;

/** Hours covered by at least one session, so sessions that ran side by side count once. */
function hoursIn(spans: [number, number][]): number {
  let total = 0, end = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return Math.round(total / HOUR);
}

const newestFirst = (a: Item, b: Item) => b.sort.localeCompare(a.sort);

/** The longest session of each project, then the longest that are left. */
function pickSessions(items: Item[]): Set<Item> {
  const minutes = (it: Item) => (it.kind === "session" ? it.minutes : 0);
  const longest = [...items].sort((a, b) => minutes(b) - minutes(a));
  const first = longest.filter((it, i) => longest.findIndex((o) => o.lane === it.lane) === i);
  return new Set([...first, ...longest.filter((it) => !first.includes(it))].slice(0, SESSIONS_PER_DAY));
}

/** The newest commit of each project, then the next newest of each, so one busy project can't fill the day. */
function pickCommits(items: Item[], limit: number): Set<Item> {
  const seen = new Map<number, number>();
  const ranked = [...items].sort(newestFirst).map((it) => {
    const turn = seen.get(it.lane) ?? 0;
    seen.set(it.lane, turn + 1);
    return { it, turn };
  });
  return new Set(ranked.sort((a, b) => a.turn - b.turn).slice(0, limit).map((r) => r.it));
}

export function buildTimeline(input: {
  lanes: Lane[]; sessions: Session[]; commits: Commit[]; shots: Shot[]; ledger?: LedgerHour[]; now: number;
}): Timeline {
  const { lanes, sessions, commits, shots, ledger, now } = input;
  const laneOf = new Map(lanes.map((l, i) => [l.name.toLowerCase(), i]));
  const byDay = new Map<string, Item[]>();
  const spans: [number, number][] = [];
  const today = dayNumber(dayFormat.format(now)), first = today - DAYS_SHOWN + 1;

  const hourOf = (ms: number) => (dayNumber(dayFormat.format(ms)) - first) * 24 + Number(hourFormat.format(ms));
  const blank = () => Array.from({ length: lanes.length + 1 }, () => new Array<number>(DAYS_SHOWN * 24).fill(0));
  const rows: Graph["rows"] = { commits: blank(), turns: blank(), tokens: blank(), tools: blank() };
  const nowHour = hourOf(now);
  const count = (metric: Metric, lane: number, hour: number, n: number) => {
    if (n && hour >= 0 && hour <= nowHour) rows[metric][lane][hour] += n;
  };
  const oldestMs = now - (nowHour + 2) * HOUR; // far enough back whatever the clocks did
  const add = (day: string, item: Item) => {
    const list = byDay.get(day);
    if (list) list.push(item);
    else byDay.set(day, [item]);
  };

  for (const s of sessions) {
    const at = when(s.source?.started_at ?? s.source?.ended_at);
    const day = at?.day ?? s.date;
    const lane = laneOf.get((s.project ?? "").toLowerCase());
    const seconds = secondsOf(s);
    if (at && seconds > 0) {
      const from = Date.parse(at.sort), to = Math.max(from + seconds * 1000, Date.parse(s.source?.ended_at ?? "") || 0);
      // Cards hold totals, so a session's turns and tokens are spread evenly from its start to its end.
      const { turns = 0, tool_calls = 0, tokens = {} } = s.source ?? {};
      const all = (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.cache_read ?? 0) + (tokens.cache_write ?? 0);
      for (let t = Math.max(from, oldestMs); t < to;) {
        const next = Math.min(to, (Math.floor(t / HOUR) + 1) * HOUR), part = (next - t) / (to - from), hour = hourOf(t);
        const worked = Math.min(next, from + seconds * 1000);
        if (hour >= 0 && worked > t) spans.push([t, worked]);
        count("turns", lane ?? lanes.length, hour, turns * part);
        count("tools", lane ?? lanes.length, hour, tool_calls * part);
        count("tokens", lane ?? lanes.length, hour, all * part);
        t = next;
      }
    }
    if (lane === undefined) continue;
    add(day, {
      kind: "session", lane, id: s.id, title: s.title, time: at?.time ?? "", sort: at?.sort ?? "",
      length: lengthOf(seconds), minutes: seconds / 60, app: s.source?.app ?? "",
      text: s.takeaway || s.result || s.summary || "", tags: (s.skills ?? []).slice(0, 4),
    });
  }
  for (const c of commits) {
    const at = when(c.at);
    const lane = lanes.findIndex((l) => l.repo === c.repo);
    if (!at || lane < 0) continue;
    add(at.day, { kind: "commit", lane, title: c.title, time: at.time, sort: at.sort, sha: c.sha.slice(0, 7), href: `https://github.com/${c.repo}/commit/${c.sha}` });
  }
  for (const s of shots) {
    const at = when(s.at);
    const lane = laneOf.get(s.project.toLowerCase());
    if (at && lane !== undefined) add(at.day, { kind: "pictures", lane, title: s.title, time: at.time, sort: at.sort, images: s.images });
  }

  const totals = { commits: 0, prs: 0, additions: 0, deletions: 0 };
  for (const h of ledger ?? []) {
    const hour = hourOf(Date.parse(`${h.hour}:00:00Z`));
    if (hour < 0 || hour > nowHour) continue;
    const lane = lanes.findIndex((l) => l.ledger?.includes(h.repo));
    count("commits", lane < 0 ? lanes.length : lane, hour, h.commits);
    totals.commits += h.commits; totals.prs += h.prs; totals.additions += h.additions; totals.deletions += h.deletions;
  }
  for (const m of ["turns", "tools", "tokens"] as const) rows[m] = rows[m].map((row) => row.map((v) => (m === "tokens" ? Math.round(v) : Math.round(v * 100) / 100)));

  const ids = [...byDay.keys()].sort().reverse();
  const days = ids.filter((id) => dayNumber(id) >= first).map((id): Day => {
    const items = (byDay.get(id) ?? []).sort(newestFirst);
    const worked = items.filter((it) => it.kind === "session");
    const pictured = items.some((it) => it.kind === "pictures");
    const keep = new Set([
      ...pickSessions(worked),
      ...pickCommits(items.filter((it) => it.kind === "commit"), pictured ? COMMITS_PER_DAY - 1 : COMMITS_PER_DAY),
    ]);
    const shown = (it: Item) => it.kind === "pictures" || keep.has(it);
    return { id, n: dayNumber(id), sessions: worked.length, top: items.filter(shown), rest: items.filter((it) => !shown(it)) };
  });

  const oldest = days.at(-1)?.n ?? 0;
  const below = lanes.map((_, lane) => {
    const worked = ids.filter((id) => byDay.get(id)?.some((it) => it.lane === lane)).map(dayNumber);
    const before = worked.find((n) => n < oldest);
    const lastShown = worked.filter((n) => n >= oldest).at(-1);
    return before !== undefined && lastShown !== undefined && lastShown - before <= QUIET;
  });
  return {
    today, days, below, total: sessions.length,
    window: { hours: hoursIn(spans), totals: ledger && totals }, graph: { now: nowHour, rows },
  };
}

// ---------- drawing ----------

const BAND = 128; // height of the woven band after each day
const r1 = (v: number) => Math.round(v * 10) / 10;
const color = (lane: number) => `var(--l${lane})`;
const stroke = (d: string, c: string, w = 2) => `<path d="${d}" stroke="${c}" stroke-width="${w}"${c === "var(--bg)" ? ` class="halo"` : ""}/>`;
const polyline = (pts: number[][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${r1(x)} ${r1(y)}`).join("");

/** Lines turning once around each other, over and under, and coming back to their own places. */
function twist(lanes: number[], count: number): string {
  const xs = lanes.map((l) => l * 16 + 8);
  const lo = Math.min(...xs), hi = Math.max(...xs), mid = (lo + hi) / 2, radius = (hi - lo) / 2;
  let under = "", over = "";
  xs.forEach((x, i) => {
    const start = radius ? Math.acos((x - mid) / radius) : 0;
    const parts: [string, string] = ["", ""];
    let run: number[][] = [], front: boolean | undefined;
    for (let j = 0; j <= 48; j++) {
      const t = j / 48, turn = 2 * Math.PI * t * t * (3 - 2 * t);
      const p = [radius ? mid + radius * Math.cos(start + turn) : mid + 7 * Math.sin(turn), 17 + (BAND - 34) * t];
      const now = Math.sin(start + turn + 1e-4) > 0;
      run.push(p);
      if (front !== undefined && now !== front) { parts[+front] += polyline(run); run = [p]; }
      front = now;
    }
    parts[+(front ?? false)] += polyline(run);
    const c = color(lanes[i]);
    under += stroke(`M${x} 0V17.5M${x} ${BAND - 17.5}V${BAND}${parts[0]}`, c);
    if (parts[1]) over += stroke(parts[1], "var(--bg)", 6) + stroke(parts[1], c);
  });
  return `<svg class="band" viewBox="0 0 ${count * 16} ${BAND}" preserveAspectRatio="none" fill="none" aria-hidden="true">${under}${over}</svg>`;
}

/** A figure eight around two pictures, or a plain loop around one. */
function loop(lane: number, pictures: number): string {
  const c = color(lane), left = "H6Q-9 189 -9 174V6Q-9 -9 6 -9";
  const body = pictures > 1
    ? stroke(`M282 189${left}H282Q295 -9 297 10C299 60 305 120 307 170Q309 189 322 189H598Q613 189 613 174V6Q613 -9 598 -9H322Q309 -9 307 10`, c) +
      stroke("M304.5 60C302 82 302 98 299.5 120", "var(--bg)", 7) + stroke("M307 10C305 60 299 120 297 170Q295 189 282 189", c)
    : stroke("M6 -9H282Q297 -9 297 6V174Q297 189 282 189H6Q-9 189 -9 174V6Q-9 -9 6 -9Z", c);
  return `<svg class="loop" viewBox="0 0 604 180" fill="none" aria-hidden="true">${body}</svg>`;
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

const icon = (body: string) => `<svg class="wi" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const CLOCK = icon(`<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.4 1.6"/>`);
const COMMIT = icon(`<circle cx="8" cy="8" r="3"/><path d="M1 8h4M11 8h4"/>`);
const PULL = icon(`<circle cx="4" cy="3.5" r="1.8"/><circle cx="4" cy="12.5" r="1.8"/><circle cx="12" cy="12.5" r="1.8"/><path d="M4 5.3v5.4M12 10.7V6a2.5 2.5 0 0 0-2.5-2.5H7.6M9.4 1.6 7.5 3.5l1.9 1.9"/>`);

export function windowHtml({ hours, totals: t }: Window): string {
  return `<b>Last ${DAYS_SHOWN} days</b>${hours ? `<span title="estimated hours">${CLOCK}~${hours}h</span>` : ""}${t
    ? `<span>${COMMIT}${t.commits.toLocaleString("en-US")}<span class="wd"> ${t.commits === 1 ? "commit" : "commits"}</span></span><span class="pr">${PULL}${plural(t.prs, "pull request")}</span><span><span class="add">+${t.additions.toLocaleString("en-US")}</span> <span class="del">−${t.deletions.toLocaleString("en-US")}</span></span>`
    : ""}`;
}

export const firstOpen = (t: Timeline): string[] => {
  const first = t.days.flatMap((d) => d.top).find((it) => it.kind === "session");
  return first?.kind === "session" ? [first.id] : [];
};

// ---------- the graph ----------

/** How tall the busiest hour is drawn, in pixels, and how many hours each one spreads to either side. */
const PEAK = 64, SPREAD = 1.4, REACH = 7;
const KERNEL = Array.from({ length: REACH * 2 + 1 }, (_, i) => Math.exp(-(((i - REACH) / SPREAD) ** 2) / 2));

/** Every row's height hour by hour, all on one scale so projects can be compared. It is the
    square root of the number, so one burst of a hundred commits doesn't flatten everything else. */
export function ridges(g: Graph, metric: Metric): number[][] {
  const smooth = g.rows[metric].map((row) => row.slice(0, g.now + 1).map((_, at) =>
    KERNEL.reduce((sum, k, i) => sum + k * (row[at + i - REACH] ?? 0), 0)));
  const top = Math.max(...smooth.flat()) || 1;
  return smooth.map((row) => row.map((v) => Math.sqrt(v / top) * PEAK));
}
const points = (heights: number[]) => heights.map((h, i) => `${i + .5} ${r1(PEAK - h)}`);
export const ridgeFill = (heights: number[]) => `M0 ${PEAK}L${points(heights).join("L")}V${PEAK}Z`;
/** The line along a row's top. Like the ones below, it stops where work stopped, whichever number is showing. */
export function ridgePath(g: Graph, row: number, heights: number[]): string {
  const work = Object.values(g.rows).map((rows) => rows[row]);
  const worked = heights.flatMap((_, at) => (work.some((hours) => hours[at] > 0) ? [at] : []));
  const running = worked.length > 0 && g.now - worked[worked.length - 1] <= QUIET * 24;
  const on = (at: number) => {
    const before = worked.findLast((h) => h <= at), after = worked.find((h) => h >= at);
    if (Math.min(at - (before ?? -Infinity), (after ?? Infinity) - at) <= REACH) return true;
    return before !== undefined && after !== undefined ? after - before <= QUIET * 24 : running;
  };
  let pen = running, path = running ? `M0 ${PEAK}` : "";
  points(heights).forEach((p, at) => {
    const down = on(at);
    if (down) path += `${pen ? "L" : "M"}${p}`;
    pen = down;
  });
  return path;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
/** A row's number for one day of the window, or for all of it. */
export function rowTotal(g: Graph, metric: Metric, row: number, day?: number): string {
  const hours = g.rows[metric][row];
  const n = Math.round((day === undefined ? hours : hours.slice(day * 24, day * 24 + 24)).reduce((a, b) => a + b, 0));
  return n < 10_000 ? n.toLocaleString("en-US") : compact.format(n);
}
const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" });
export const dayLabel = (t: Timeline, lanes: Lane[], metric: Metric, day: number) =>
  `${shortDay(t.today - DAYS_SHOWN + 1 + day)}, ${METRICS[metric].toLowerCase()}: ${[...lanes.map((l) => l.name), "Other"].map((name, i) => `${name} ${rowTotal(t.graph, metric, i, day)}`).join(", ")}`;

/** Each project's line bends off and runs through the week, rising where the work was. */
function graphHtml(t: Timeline, lanes: Lane[], view: View, lines: (lane: number) => string, plain: string): string {
  const { graph } = t, { metric } = view;
  const names = [...lanes.map((l) => l.name), "Other"];
  const worked = (i: number) => Object.values(graph.rows).some((rows) => rows[i].some((v) => v > 0));
  const heights = ridges(graph, metric);
  const tabs = (Object.keys(METRICS) as Metric[]).map((m) => `<button type="button" data-metric="${m}" aria-pressed="${m === metric}">${METRICS[m]}</button>`).join("");
  const rows = names.map((name, i) => {
    if (!worked(i)) return "";
    const c = i < lanes.length ? color(i) : "var(--mu)";
    const off = view.lane !== null && view.lane !== i ? " off" : "";
    return `<li class="row rg${off}" data-row="${i}"><span class="ln" aria-hidden="true">${i < lanes.length ? lines(i) : plain}</span><div class="cell"><span class="rn">${esc(name)}</span><svg viewBox="0 0 ${DAYS_SHOWN * 24} ${PEAK}" preserveAspectRatio="none" aria-hidden="true" style="--c:${c}"><path class="rf" d="${ridgeFill(heights[i])}"/><path class="rl" d="${ridgePath(graph, i, heights[i])}"/></svg><b class="m">${rowTotal(graph, metric, i)}</b></div></li>`;
  }).join("");
  const listed = new Set(t.days.map((d) => d.n));
  const days = Array.from({ length: DAYS_SHOWN }, (_, d) => {
    const n = t.today - DAYS_SHOWN + 1 + d;
    const text = `<span><span class="wd">${weekday.format(n * 86_400_000)} </span>${new Date(n * 86_400_000).getUTCDate()}</span>`;
    const attrs = `data-day="${d}" aria-label="${esc(dayLabel(t, lanes, metric, d))}"`;
    return listed.has(n) ? `<a href="#d-${dayId(n)}" ${attrs}>${text}</a>` : `<span role="img" ${attrs}>${text}</span>`;
  }).join("");
  return `<section class="gr" style="--rows:${names.filter((_, i) => worked(i)).length}" aria-label="The last ${DAYS_SHOWN} days by the hour"><div class="wk"><span></span><span class="ln" aria-hidden="true">${plain}</span><div class="gt" role="group" aria-label="What to show">${tabs}</div></div><ol>${rows}</ol><div class="wk gx"><span></span><span class="ln" aria-hidden="true">${plain}</span><div class="gd m">${days}</div></div></section>`;
}

type Row = { n: number; lanes: number[] } & ({ item: Item } | { more: Item[]; open: boolean } | { gap: true });

export function timelineHtml(t: Timeline, lanes: Lane[], view: View): string {
  const all = lanes.map((_, i) => i);
  const mine = (it: Item) => view.lane === null || it.lane === view.lane;

  const days = t.days.flatMap((day) => {
    const top = day.top.filter(mine), rest = day.rest.filter(mine), open = view.more.has(day.id);
    if (!top.length && !rest.length) return [];
    const rows: Row[] = (open ? [...top, ...rest] : top).map((item) => ({ n: day.n, lanes: [item.lane], item }));
    if (rest.length) rows.push({ n: day.n, lanes: open ? [] : [...new Set(rest.map((it) => it.lane))], more: rest, open });
    else rows.push({ n: day.n, lanes: [], gap: true });
    return [{ day, rows }];
  });

  // Which rows each line stops at, and so whether it's running just above or just below any row.
  const flat = days.flatMap((d) => d.rows);
  const stops = all.map((i) => flat.flatMap((r, at) => (r.lanes.includes(i) ? [at] : [])));
  const near = (a: number, b: number) => Math.abs(a - b) <= QUIET;
  const reachesTop = all.map((i) => stops[i].length > 0 && near(t.today, flat[stops[i][0]].n));
  const reachesEnd = all.map((i) => stops[i].length > 0 && t.below[i]);
  const joined = (i: number, before: number | undefined, after: number | undefined) =>
    before === undefined ? reachesTop[i] : after === undefined ? reachesEnd[i] : near(flat[before].n, flat[after].n);
  const above = (i: number, at: number) => joined(i, stops[i].findLast((s) => s < at), stops[i].find((s) => s >= at));
  const under = (i: number, at: number) => joined(i, stops[i].findLast((s) => s <= at), stops[i].find((s) => s > at));

  const seg = (i: number, style = "") => `<i class="sg k${i}"${style ? ` style="${style}"` : ""}></i>`;
  const passing = (at: number) => all.filter((i) => above(i, at)).map((i) => seg(i)).join("");

  // The branch from a line to its item: a bend, then a straight run woven over and under each line it meets.
  const branch = (i: number, up: boolean, down: boolean, running: number[]) => {
    if (!up && !down) return "";
    const crossed = running.filter((k) => k > i);
    const over = crossed.filter((_, m) => m % 2 === 0).map((k) => `<i class="hv k${k}"></i>`).join("");
    const beneath = crossed.filter((_, m) => m % 2 === 1).map((k) => `<i class="hh k${k}"></i><i class="xx k${k}"></i>`).join("");
    return `<i class="bn ${down ? "dn" : "up"} k${i}"></i>${over}<i class="br k${i}"></i>${beneath}`;
  };

  const meta = (it: Item, extra: string) => `<b>${esc(lanes[it.lane].name)}</b>${it.time ? `<span class="tp"> · ${it.time}</span>` : ""}${extra}`;
  const itemHtml = (it: Item): string => {
    switch (it.kind) {
      case "session": {
        const tags = it.tags.map((x) => `<a href="/build-log?tech=${encodeURIComponent(x)}">${esc(x)}</a>`).join(" · ");
        return `<details class="bd" data-id="${esc(it.id)}"${view.open.has(it.id) ? " open" : ""}><summary><span class="tt">${esc(it.title)}</span><span class="mt m">${meta(it, `${it.length ? ` · ${it.length}` : ""}${it.app ? `<span class="ap"> · ${esc(it.app)}</span>` : ""}`)}</span></summary>${it.text ? `<p class="sm">${esc(it.text)}</p>` : ""}${tags ? `<p class="tg m">${tags}</p>` : ""}</details>`;
      }
      case "commit":
        return `<a class="co m" href="${esc(it.href)}"><span>${esc(it.title)}</span><span class="ap">${esc(it.sha)}</span><span class="tp">${it.time}</span></a>`;
      case "pictures": {
        const pictures = it.images.map((g) => {
          const dark = g.dark ? `<source srcset="${esc(g.dark)}" media="(prefers-color-scheme: dark)">` : "";
          return `<a href="${esc(g.src)}" data-zoom aria-label="${esc(`Enlarge: ${g.alt}`)}"><picture>${dark}<img src="${esc(g.src)}" width="${g.width}" height="${g.height}" alt="${esc(g.alt)}" loading="lazy" decoding="async"></picture></a>`;
        }).join("");
        return `<div class="pics"><span class="tie k${it.lane}" aria-hidden="true"></span><p class="tt">${esc(it.title)}</p><p class="mt m">${meta(it, "")}</p><div class="pg">${loop(it.lane, it.images.length)}${pictures}</div></div>`;
      }
    }
  };
  const nodeSize = (it: Item) => {
    if (it.kind === "commit") return 7;
    if (it.kind === "pictures") return 11;
    return it.minutes >= 60 ? 13 : it.minutes >= 15 ? 10 : 8;
  };

  let at = 0;
  const body = days.map(({ day, rows }) => {
    const through = `<span class="ln" aria-hidden="true">${passing(at)}</span>`;
    const list = rows.map((row) => {
      const here = at++;
      const item = "item" in row ? row.item : undefined;
      const running: number[] = [];
      let lines = "";
      for (const i of all) {
        const up = above(i, here), down = under(i, here), bend = item?.lane === i ? "var(--r)" : "0px";
        if (up && down) { lines += seg(i); running.push(i); }
        else if (up) lines += seg(i, `bottom:calc(100% - var(--y) + ${bend})`);
        else if (down) lines += seg(i, `top:calc(var(--y) + ${bend})`);
      }
      if (item) {
        lines += branch(item.lane, above(item.lane, here), under(item.lane, here), running);
        lines += `<i class="nd k${item.lane}${item.kind === "session" ? "" : " sq"}" style="--s:${nodeSize(item)}px"></i>`;
        return `<li class="row ${item.kind}"><span class="tm m">${item.time}</span><span class="ln" aria-hidden="true">${lines}</span><div class="cell">${itemHtml(item)}</div></li>`;
      }
      lines += row.lanes.map((i) => `<i class="nd hl k${i}"></i>`).join("");
      const live = all.filter((i) => under(i, here));
      let more = "";
      if ("more" in row) {
        const each = row.lanes.map((i) => `${lanes[i].name} ${row.more.filter((it) => it.lane === i).length}`).join(", ");
        more = `<button class="mo m" type="button" data-more="${day.id}" aria-expanded="${row.open}">${row.open ? "show less" : `${row.more.length} more${view.lane === null ? `: ${esc(each)}` : ""}`}</button>`;
      }
      return `<li class="row end"><span></span><span class="ln" aria-hidden="true">${lines}</span><div class="cell">${more}</div>${live.length ? twist(live, lanes.length) : ""}</li>`;
    }).join("");
    const count = view.lane === null && day.sessions ? plural(day.sessions, "session") : "";
    return `<section class="day" id="d-${day.id}"><h2>${through}<time class="dt" datetime="${day.id}">${shortDay(day.n)}</time><span class="m">${count}</span></h2><ol>${list}</ol></section>`;
  }).join("");

  // Lines that reach the top pass every row of the graph, and each bends off at its own.
  const top = all.filter((i) => reachesTop[i]), plain = top.map((i) => seg(i)).join("");
  const graph = graphHtml(t, lanes, view, (i) => plain + branch(i, reachesTop[i], reachesTop[i], top), plain);
  const totals = view.lane === null ? `<div class="wk top"><span></span><span class="ln" aria-hidden="true">${plain}</span><p class="m">${windowHtml(t.window)}</p></div>` : "";

  const ends = (on: boolean[]) => all.filter((i) => on[i]).map((i) => seg(i)).join("");
  return `<div class="head"><span class="ln rails" aria-hidden="true">${ends(reachesTop)}</span></div>${totals}${graph}${body}<div class="wk foot"><span></span><span class="ln" aria-hidden="true">${ends(reachesEnd)}</span><p class="m"><a href="/build-log">all ${plural(t.total, "session")} <span aria-hidden="true">→</span></a></p></div>`;
}
