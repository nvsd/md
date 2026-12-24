// The homepage timeline: one line per project, with a branch to every session, commit, and picture.
// The Worker draws it into the page, and client/timeline.ts draws it again when a filter or "more" changes
// what's on it, so both sides share this file and it must stay free of anything only one of them has.
import { esc } from "./esc";

export type Lane = { name: string; color: string; repo?: string };
export type Picture = { src: string; dark?: string; width: number; height: number; alt: string };
export type Shot = { title: string; project: string; at: string; images: Picture[] };
export type Commit = { sha: string; repo: string; at: string; title: string };
export type Session = {
  id: string; date: string; title: string; project?: string; skills?: string[];
  takeaway?: string; result?: string; summary?: string;
  source?: { app?: string; started_at?: string; ended_at?: string; duration_seconds?: number; active_seconds?: number };
};
export type WeekTotals = { week: number; commits: number; prs: number; additions: number; deletions: number };

type Base = { lane: number; title: string; time: string; sort: string };
export type Item =
  | (Base & { kind: "session"; id: string; length: string; minutes: number; app: string; text: string; tags: string[] })
  | (Base & { kind: "commit"; sha: string; href: string })
  | (Base & { kind: "pictures"; images: Picture[] });
export type Week = { label: string; hours: number; totals?: WeekTotals };
export type Day = { id: string; n: number; sessions: number; top: Item[]; rest: Item[]; week?: Week };
/** `below[i]` says that line i was also worked on shortly before the oldest day shown. */
export type Timeline = { today: number; days: Day[]; below: boolean[]; total: number };
export type View = { lane: number | null; more: ReadonlySet<string>; open: ReadonlySet<string> };

const ZONE = "America/Chicago";
const DAYS_SHOWN = 14;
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
/** Sunday of the day's week. The epoch was a Thursday. */
const sundayOf = (n: number) => n - ((n + 4) % 7);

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
  return Math.round(total / 3_600_000);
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
  lanes: Lane[]; sessions: Session[]; commits: Commit[]; shots: Shot[]; weeks: WeekTotals[]; now: number;
}): Timeline {
  const { lanes, sessions, commits, shots, weeks, now } = input;
  const laneOf = new Map(lanes.map((l, i) => [l.name.toLowerCase(), i]));
  const byDay = new Map<string, Item[]>();
  const spans = new Map<number, [number, number][]>();
  const add = (day: string, item: Item) => {
    const list = byDay.get(day);
    if (list) list.push(item);
    else byDay.set(day, [item]);
  };

  for (const s of sessions) {
    const at = when(s.source?.started_at ?? s.source?.ended_at);
    const day = at?.day ?? s.date;
    const seconds = secondsOf(s);
    if (at && seconds > 0) {
      const sunday = sundayOf(dayNumber(day)), from = Date.parse(at.sort);
      spans.set(sunday, [...(spans.get(sunday) ?? []), [from, from + seconds * 1000]]);
    }
    const lane = laneOf.get((s.project ?? "").toLowerCase());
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

  const ids = [...byDay.keys()].sort().reverse();
  let lastSunday: number | undefined;
  const days = ids.slice(0, DAYS_SHOWN).map((id): Day => {
    const n = dayNumber(id), sunday = sundayOf(n);
    const items = (byDay.get(id) ?? []).sort(newestFirst);
    const worked = items.filter((it) => it.kind === "session");
    const pictured = items.some((it) => it.kind === "pictures");
    const keep = new Set([
      ...pickSessions(worked),
      ...pickCommits(items.filter((it) => it.kind === "commit"), pictured ? COMMITS_PER_DAY - 1 : COMMITS_PER_DAY),
    ]);
    const shown = (it: Item) => it.kind === "pictures" || keep.has(it);
    const day: Day = { id, n, sessions: worked.length, top: items.filter(shown), rest: items.filter((it) => !shown(it)) };
    if (sunday !== lastSunday) {
      lastSunday = sunday;
      day.week = {
        label: `Week of ${shortDay(sunday)}`,
        hours: hoursIn(spans.get(sunday) ?? []),
        totals: weeks.find((w) => w.week === sunday * 86_400),
      };
    }
    return day;
  });

  const oldest = days.at(-1)?.n ?? 0;
  const below = lanes.map((_, lane) => {
    const worked = ids.filter((id) => byDay.get(id)?.some((it) => it.lane === lane)).map(dayNumber);
    const before = worked.find((n) => n < oldest);
    const lastShown = worked.filter((n) => n >= oldest).at(-1);
    return before !== undefined && lastShown !== undefined && lastShown - before <= QUIET;
  });
  return { today: dayNumber(dayFormat.format(now)), days, below, total: sessions.length };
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

export function weekHtml(week?: Week): string {
  if (!week) return "";
  const t = week.totals;
  return `<b>${esc(week.label)}</b>${week.hours ? `<span title="estimated hours">${CLOCK}~${week.hours}h</span>` : ""}${t
    ? `<span>${COMMIT}${t.commits.toLocaleString("en-US")}<span class="wd"> ${t.commits === 1 ? "commit" : "commits"}</span></span><span class="pr">${PULL}${plural(t.prs, "pull request")}</span><span><span class="add">+${t.additions.toLocaleString("en-US")}</span> <span class="del">−${t.deletions.toLocaleString("en-US")}</span></span>`
    : ""}`;
}

export const firstOpen = (t: Timeline): string[] => {
  const first = t.days.flatMap((d) => d.top).find((it) => it.kind === "session");
  return first?.kind === "session" ? [first.id] : [];
};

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

  let at = 0, week = 0;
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
    const head = day.week && view.lane === null
      ? `<div class="wk" data-w="${week++}"><span></span>${through}<p class="m">${weekHtml(day.week)}</p></div>`
      : "";
    const count = view.lane === null && day.sessions ? plural(day.sessions, "session") : "";
    return `${head}<section class="day"><h2>${through}<time class="dt" datetime="${day.id}">${shortDay(day.n)}</time><span class="m">${count}</span></h2><ol>${list}</ol></section>`;
  }).join("");

  const ends = (on: boolean[]) => all.filter((i) => on[i]).map((i) => seg(i)).join("");
  return `<div class="head"><span class="ln rails" aria-hidden="true">${ends(reachesTop)}</span></div>${body}<div class="wk foot"><span></span><span class="ln" aria-hidden="true">${ends(reachesEnd)}</span><p class="m"><a href="/build-log">all ${plural(t.total, "session")} <span aria-hidden="true">→</span></a></p></div>`;
}
