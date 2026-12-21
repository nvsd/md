// Minimal server-rendered SVG multi-axis charts and terminal bar charts.
// Zero JS, zero external libraries, adapts to light and dark via CSS variables.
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

// Minimal dual-axis SVG:
//   Left Y-axis  = Commits (bars) & PRs merged (solid fg line)
//   Right Y-axis = Lines added (green line) & Lines removed (red dashed line)
export function multiAxisChartSvg(points: AxisPoint[], ariaLabel: string): string {
  if (!points.length) return "";
  const W = 680, H = 228;
  const padL = 44, padR = 50, padT = 16, padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = points.length;

  const maxLeft = Math.max(1, ...points.map((p) => Math.max(p.commits, p.prs)));
  const maxRight = Math.max(1, ...points.map((p) => Math.max(p.additions, p.deletions)));

  const step = plotW / Math.max(1, n);
  const barW = Math.max(4, Math.min(28, step * 0.56));
  const xAt = (i: number) => padL + step * i + step / 2;
  const yL = (v: number) => padT + plotH - (v / maxLeft) * plotH;
  const yR = (v: number) => padT + plotH - (v / maxRight) * plotH;

  // 4 horizontal gridlines (0%, 33%, 66%, 100%)
  const ticks = [0, 0.333, 0.667, 1];
  const grid = ticks.map((t) => {
    const y = (padT + plotH * (1 - t)).toFixed(1);
    const lVal = fmtNum(maxLeft * t);
    const rVal = fmtNum(maxRight * t);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="ch-grid"/>` +
      `<text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" class="ch-axis">${esc(lVal)}</text>` +
      `<text x="${W - padR + 6}" y="${Number(y) + 3}" text-anchor="start" class="ch-axis">${esc(rVal)}</text>`;
  }).join("");

  // Commit bars (left axis)
  const bars = points.map((p, i) => {
    const x = (xAt(i) - barW / 2).toFixed(1);
    const y = yL(p.commits);
    const h = Math.max(p.commits > 0 ? 1.5 : 0, padT + plotH - y);
    return `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" class="ch-bar"><title>${esc(p.title)}</title></rect>`;
  }).join("");

  const poly = (vals: number[], yFn: (v: number) => number) =>
    vals.map((v, i) => `${xAt(i).toFixed(1)},${yFn(v).toFixed(1)}`).join(" ");

  const addLine = n > 1 ? `<polyline points="${poly(points.map((p) => p.additions), yR)}" class="ch-line ch-add"/>` : "";
  const delLine = n > 1 ? `<polyline points="${poly(points.map((p) => p.deletions), yR)}" class="ch-line ch-del"/>` : "";
  const prLine = n > 1 ? `<polyline points="${poly(points.map((p) => p.prs), yL)}" class="ch-line ch-pr"/>` : "";

  const dots = points.map((p, i) => {
    const cx = xAt(i).toFixed(1);
    return `<circle cx="${cx}" cy="${yR(p.additions).toFixed(1)}" r="2.2" class="ch-dot ch-add"><title>${esc(p.title)}</title></circle>` +
      `<circle cx="${cx}" cy="${yL(p.prs).toFixed(1)}" r="2.2" class="ch-dot ch-pr"><title>${esc(p.title)}</title></circle>`;
  }).join("");

  // Show at most ~7 evenly spaced X labels so labels never collide
  const labelStride = Math.max(1, Math.ceil(n / 7));
  // The last label always shows, so drop the evenly spaced one before it when the two would touch.
  const lastStrided = Math.floor((n - 1) / labelStride) * labelStride;
  const xLabels = points.map((p, i) => {
    if (i !== 0 && i !== n - 1 && i % labelStride !== 0) return "";
    if (i === lastStrided && i !== n - 1 && n - 1 - i < labelStride * 0.75) return "";
    return `<text x="${xAt(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="ch-axis">${esc(p.label)}</text>`;
  }).join("");

  return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">${grid}${bars}${addLine}${delLine}${prLine}${dots}${xLabels}</svg>` +
    `<figcaption class="ch-legend">` +
    `<span><i class="lg-bar"></i>Commits</span>` +
    `<span><i class="lg-pr"></i>Pull requests</span>` +
    `<span class="lg-axis">left axis</span>` +
    `<span><i class="lg-add"></i>Lines added</span>` +
    `<span><i class="lg-del"></i>Lines removed</span>` +
    `<span class="lg-axis">right axis</span>` +
    `</figcaption></figure>`;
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
  host: string,
  color: boolean,
): string {
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const green = (s: string) => (color ? `\x1b[32m${s}\x1b[0m` : s);
  const red = (s: string) => (color ? `\x1b[31m${s}\x1b[0m` : s);

  const lines: string[] = [
    `${bold(host + "/stats")}  ${presence.online ? green("● online now") : dim(`○ last shipped ${relativeTime(presence.lastShippedAt) || "recently"}`)}`,
    "",
    `${bold(summary.totals.commits.toLocaleString("en-US"))} commits · ${bold(summary.pullRequests.totals.merged.toLocaleString("en-US"))} PRs merged · ${green("+" + summary.totals.additions.toLocaleString("en-US"))} ${red("−" + summary.totals.deletions.toLocaleString("en-US"))} · ${summary.totals.projects} projects`,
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
