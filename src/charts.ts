// Minimal server-rendered SVG multi-axis charts and terminal bar charts.
// Zero JS, zero external libraries, adapts to light and dark via CSS variables.
import { type Usage, usageDates, usageText } from "./usage";
import { esc } from "./shared";
import type { PresenceState, StatsSummary, WeeklyPoint } from "./stats";

export type AxisPoint = {
  label: string;
  title: string;
  commits: number;
  prs: number;
  additions: number;
  deletions: number;
};

function fmtNum(n: number): string {
  if (n < 0) return `−${fmtNum(-n)}`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}

function fmtWeek(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function weeklyToPoints(weeks: WeeklyPoint[]): AxisPoint[] {
  return weeks.map((w) => {
    const label = fmtWeek(w.week);
    return {
      label,
      title: `Week of ${label}: ${w.commits.toLocaleString("en-US")} commits, ${w.prs.toLocaleString("en-US")} PRs, +${w.additions.toLocaleString("en-US")} / −${w.deletions.toLocaleString("en-US")}`,
      commits: w.commits,
      prs: w.prs,
      additions: w.additions,
      deletions: w.deletions,
    };
  });
}

export function yearlyToPoints(summary: StatsSummary): AxisPoint[] {
  const prByYear = new Map(summary.pullRequests.years.map((y) => [y.year, y.merged]));
  return summary.years.map((y) => {
    const prs = prByYear.get(y.year) ?? 0;
    return {
      label: String(y.year),
      title: `${y.year}: ${y.commits.toLocaleString("en-US")} commits, ${prs.toLocaleString("en-US")} PRs, +${y.additions.toLocaleString("en-US")} / −${y.deletions.toLocaleString("en-US")}`,
      commits: y.commits,
      prs,
      additions: y.additions,
      deletions: y.deletions,
    };
  });
}

// Small charts, one measure each, each drawn the way that measure reads best. They share a 340-wide
// viewBox so text stays the same size whether two sit side by side or one fills a phone.
const CW = 340, CH = 132, PL = 34, PR = 8, PT = 10, PB = 20;
const plotW = CW - PL - PR, plotH = CH - PT - PB;

type Frame = { n: number; xAt: (i: number) => number; step: number };
function frame(n: number): Frame {
  const step = plotW / Math.max(1, n);
  return { n, step, xAt: (i) => PL + step * i + step / 2 };
}

// A few date labels, evenly spaced, always including the last, never touching.
function xLabels(points: AxisPoint[], f: Frame, y = CH - 5): string {
  const n = points.length;
  const stride = Math.max(1, Math.ceil(n / 4));
  const last = Math.floor((n - 1) / stride) * stride;
  return points.map((p, i) => {
    if (i !== n - 1 && i % stride !== 0) return "";
    if (i === last && i !== n - 1 && n - 1 - i < stride * 0.75) return "";
    const anchor = i === 0 ? "start" : i === n - 1 ? "end" : "middle";
    const x = i === 0 ? PL : i === n - 1 ? CW - PR : f.xAt(i);
    return `<text x="${x.toFixed(1)}" y="${y}" text-anchor="${anchor}" class="ch-axis">${esc(p.label)}</text>`;
  }).join("");
}

function yGrid(max: number, yAt: (v: number) => number, fmt = fmtNum): string {
  return [0, 0.5, 1].map((t) => {
    const y = yAt(max * t).toFixed(1);
    return `<line x1="${PL}" y1="${y}" x2="${CW - PR}" y2="${y}" class="ch-grid"/><text x="${PL - 6}" y="${Number(y) + 3}" text-anchor="end" class="ch-axis">${esc(fmt(max * t))}</text>`;
  }).join("");
}

function figure(title: string, note: string, svg: string, aria: string, wide = false): string {
  return `<figure class="mini${wide ? " wide" : ""}"><figcaption><span>${esc(title)}</span><span>${note}</span></figcaption><svg viewBox="0 0 ${CW} ${CH}" role="img" aria-label="${esc(aria)}">${svg}</svg></figure>`;
}

const total = (points: AxisPoint[], k: "commits" | "prs" | "additions" | "deletions") => points.reduce((s, p) => s + p[k], 0);

// Commits: plain columns, the busiest period stands out on its own.
function commitColumns(points: AxisPoint[]): string {
  const f = frame(points.length);
  const max = Math.max(1, ...points.map((p) => p.commits));
  const yAt = (v: number) => PT + plotH - (v / max) * plotH;
  const w = Math.max(3, Math.min(18, f.step * 0.62));
  const peak = points.reduce((m, p, i) => (p.commits > points[m].commits ? i : m), 0);
  const bars = points.map((p, i) => {
    const y = yAt(p.commits), h = Math.max(p.commits > 0 ? 1.5 : 0, PT + plotH - y);
    return `<rect x="${(f.xAt(i) - w / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" class="ch-bar${i === peak ? " peak" : ""}"><title>${esc(p.title)}</title></rect>`;
  }).join("");
  return figure("Commits", `<b>${esc(fmtNum(total(points, "commits")))}</b>`, yGrid(max, yAt) + bars + xLabels(points, f), "Commits per period");
}

// Pull requests: a filled line, read for its shape over time, with the latest value marked.
function prArea(points: AxisPoint[]): string {
  const f = frame(points.length);
  const max = Math.max(1, ...points.map((p) => p.prs));
  const yAt = (v: number) => PT + plotH - (v / max) * plotH;
  const pts = points.map((p, i) => `${f.xAt(i).toFixed(1)},${yAt(p.prs).toFixed(1)}`);
  const base = (PT + plotH).toFixed(1);
  const area = points.length > 1 ? `<polygon points="${f.xAt(0).toFixed(1)},${base} ${pts.join(" ")} ${f.xAt(points.length - 1).toFixed(1)},${base}" class="ch-area"/>` : "";
  const line = points.length > 1 ? `<polyline points="${pts.join(" ")}" class="ch-line ch-pr"/>` : "";
  const hits = points.map((p, i) => `<rect x="${(f.xAt(i) - f.step / 2).toFixed(1)}" y="${PT}" width="${f.step.toFixed(1)}" height="${plotH}" class="ch-hit"><title>${esc(p.title)}</title></rect>`).join("");
  const li = points.length - 1;
  const dot = `<circle cx="${f.xAt(li).toFixed(1)}" cy="${yAt(points[li].prs).toFixed(1)}" r="3" class="ch-dot ch-pr"/>`;
  return figure("Pull requests merged", `<b>${esc(fmtNum(total(points, "prs")))}</b>`, yGrid(max, yAt) + area + line + dot + hits + xLabels(points, f), "Pull requests merged per period");
}

// Lines changed: diverging columns, added grows up in green and removed grows down in red, on one scale.
function lineDiverging(points: AxisPoint[]): string {
  const f = frame(points.length);
  const max = Math.max(1, ...points.map((p) => Math.max(p.additions, p.deletions)));
  const mid = PT + plotH / 2, half = plotH / 2;
  const w = Math.max(3, Math.min(18, f.step * 0.62));
  const bars = points.map((p, i) => {
    const x = (f.xAt(i) - w / 2).toFixed(1);
    const up = (p.additions / max) * half, down = (p.deletions / max) * half;
    return `<g><title>${esc(p.title)}</title><rect x="${x}" y="${(mid - up).toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(p.additions ? 1 : 0, up).toFixed(1)}" rx="1.5" class="ch-up"/><rect x="${x}" y="${mid.toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(p.deletions ? 1 : 0, down).toFixed(1)}" rx="1.5" class="ch-down"/></g>`;
  }).join("");
  const axis = `<line x1="${PL}" y1="${mid}" x2="${CW - PR}" y2="${mid}" class="ch-zero"/>` +
    `<text x="${PL - 6}" y="${PT + 7}" text-anchor="end" class="ch-axis">+${esc(fmtNum(max))}</text>` +
    `<text x="${PL - 6}" y="${mid + 3}" text-anchor="end" class="ch-axis">0</text>` +
    `<text x="${PL - 6}" y="${PT + plotH}" text-anchor="end" class="ch-axis">−${esc(fmtNum(max))}</text>`;
  const note = `<span class="add">+${esc(fmtNum(total(points, "additions")))}</span> <span class="del">−${esc(fmtNum(total(points, "deletions")))}</span>`;
  return figure("Lines added and removed", note, axis + bars + xLabels(points, f), "Lines added above the line and removed below it, per period");
}

// Net size: a running total of added minus removed, so growth and cleanups read as slope.
function netStep(points: AxisPoint[]): string {
  const f = frame(points.length);
  let run = 0;
  const cum = points.map((p) => (run += p.additions - p.deletions));
  const lo = Math.min(0, ...cum), hi = Math.max(1, ...cum);
  const yAt = (v: number) => PT + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
  const path = cum.map((v, i) => {
    const x0 = (PL + f.step * i).toFixed(1), x1 = (PL + f.step * (i + 1)).toFixed(1), y = yAt(v).toFixed(1);
    return `${i === 0 ? "M" : "L"}${x0},${y} L${x1},${y}`;
  }).join(" ");
  const grid = [lo, (lo + hi) / 2, hi].map((v) => {
    const y = yAt(v).toFixed(1);
    return `<line x1="${PL}" y1="${y}" x2="${CW - PR}" y2="${y}" class="ch-grid"/><text x="${PL - 6}" y="${Number(y) + 3}" text-anchor="end" class="ch-axis">${esc(fmtNum(v))}</text>`;
  }).join("");
  const hits = points.map((p, i) => `<rect x="${(PL + f.step * i).toFixed(1)}" y="${PT}" width="${f.step.toFixed(1)}" height="${plotH}" class="ch-hit"><title>${esc(`${p.label}: ${cum[i] >= 0 ? "+" : "−"}${Math.abs(cum[i]).toLocaleString("en-US")} lines so far`)}</title></rect>`).join("");
  return figure("Net lines, running total", `<b>${cum[cum.length - 1] >= 0 ? "+" : "−"}${esc(fmtNum(Math.abs(cum[cum.length - 1] ?? 0)))}</b>`, grid + `<path d="${path}" class="ch-line ch-net"/>` + hits + xLabels(points, f), "Running total of lines added minus lines removed");
}

// A strip of squares, one per period, shaded by commits, for the rhythm at a glance.
export function activityStripHtml(points: AxisPoint[]): string {
  if (!points.length) return "";
  const max = Math.max(1, ...points.map((p) => p.commits));
  const cells = points.map((p) => {
    // A log scale, so one huge week doesn't flatten every other week to the lightest shade.
    const level = p.commits === 0 ? 0 : Math.max(1, Math.ceil((Math.log1p(p.commits) / Math.log1p(max)) * 4));
    return `<li class="l${level}" title="${esc(p.title)}"><span class="visually-hidden">${esc(p.title)}</span></li>`;
  }).join("");
  return `<div class="strip"><ol style="--n:${points.length}">${cells}</ol><p class="strip-key"><span>${esc(points[0].label)}</span><span class="strip-scale" aria-hidden="true">less<i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i>more</span><span>${esc(points[points.length - 1].label)}</span></p></div>`;
}

export function activityChartsHtml(points: AxisPoint[]): string {
  if (!points.length) return "";
  return `<div class="minis">${commitColumns(points)}${prArea(points)}${lineDiverging(points)}${netStep(points)}</div>`;
}

export function languageBarsHtml(languages: { name: string; projects: number }[]): string {
  if (!languages.length) return "";
  const max = Math.max(1, ...languages.map((l) => l.projects));
  return `<ul class="bars">${languages.map((l) => {
    const pct = Math.max(3, Math.round((l.projects / max) * 100));
    return `<li><span class="bar-name">${esc(l.name)}</span><span class="bar-track"><i style="width:${pct}%"></i></span><span class="bar-val">${l.projects}</span></li>`;
  }).join("")}</ul>`;
}

export function audienceSplitHtml(human: number, agent: number): string {
  const total = human + agent;
  const hPct = total > 0 ? Math.round((human / total) * 100) : 100;
  const aPct = total > 0 ? 100 - hPct : 0;
  return `<div class="split">` +
    `<div class="split-bar" aria-hidden="true"><i class="sp-h" style="width:${hPct}%"></i><i class="sp-a" style="width:${aPct}%"></i></div>` +
    `<p class="muted"><b>${human.toLocaleString("en-US")}</b> human visits (${hPct}%) · <b>${agent.toLocaleString("en-US")}</b> agent reads (${aPct}%)</p>` +
    `</div>`;
}

export function relativeTime(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function renderStatsTerminal(
  summary: StatsSummary,
  weekly: WeeklyPoint[],
  humanVisits: number,
  agentReads: number,
  presence: PresenceState,
  usage: Usage,
  host: string,
  color: boolean,
): string {
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const green = (s: string) => (color ? `\x1b[32m${s}\x1b[0m` : s);
  const red = (s: string) => (color ? `\x1b[31m${s}\x1b[0m` : s);

  const lines: string[] = [
    `${bold(host + "/metadata")}  ${presence.online ? green("● online now") : dim(`○ last shipped ${relativeTime(presence.lastShippedAt) || "recently"}`)}`,
    "",
    `${bold(summary.totals.commits.toLocaleString("en-US"))} commits · ${bold(summary.pullRequests.totals.merged.toLocaleString("en-US"))} PRs merged · ${green("+" + summary.totals.additions.toLocaleString("en-US"))} ${red("−" + summary.totals.deletions.toLocaleString("en-US"))} · ${summary.totals.projects} projects`,
    `${usageText(usage)} ${dim(`(chats with AI, ${usageDates(usage)})`)}`,
    `${bold(humanVisits.toLocaleString("en-US"))} human visits · ${bold(agentReads.toLocaleString("en-US"))} agent reads`,
    "",
  ];

  const series = weekly.length ? weekly.slice(-12).map((w) => ({ label: fmtWeek(w.week).padEnd(6), commits: w.commits, add: w.additions }))
    : summary.years.map((y) => ({ label: String(y.year).padEnd(6), commits: y.commits, add: y.additions }));
  const maxC = Math.max(1, ...series.map((s) => s.commits));
  lines.push(bold(weekly.length ? "Recent weeks (commits)" : "By year (commits)"));
  for (const row of series) {
    const bars = Math.max(row.commits > 0 ? 1 : 0, Math.round((row.commits / maxC) * 24));
    lines.push(`  ${dim(row.label)}  ${"█".repeat(bars).padEnd(24)}  ${row.commits.toLocaleString("en-US").padStart(6)}  ${green("+" + fmtNum(row.add))}`);
  }
  lines.push("");
  return lines.join("\n");
}
