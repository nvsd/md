// Counts every commit a GitHub account has made and writes the totals to
// public/stats.json and public/stats.md.
//
// Usage: GITHUB_TOKEN=... bun scripts/commit-stats.mjs
//
// It also counts pull requests and collects their titles. Titles from public
// projects go on the page after the privacy check. Titles from private
// projects are written only to the private worklog repository (WORKLOG_REPO,
// default nvsd/worklog) as prs/pending.json, without project names, and wait
// for approval on /review before they show up on /prs.
//
// The token decides what gets counted. A classic token with the `repo` and
// `read:org` scopes (authorized for single sign-on in any organization that
// asks for it) sees private and work projects too.
//
// Privacy: only totals are written or printed. Project names, commit
// messages, and code never leave this script, so its output is safe to
// publish and its logs are safe to show in a public Actions run.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCK } from "../aggregator/privacy.ts";

const API = process.env.GITHUB_API || "https://api.github.com";
const TOKEN = process.env.GITHUB_TOKEN;
const ROOT = new URL("..", import.meta.url).pathname;
const OUT = process.env.STATS_OUT || join(ROOT, "public");
const SEARCH_LIMIT = 1000; // GitHub search never returns more than this
const WORKLOG = process.env.WORKLOG_REPO ?? "nvsd/worklog";
const RECENT_PUBLIC = 200;

if (!TOKEN) {
	console.error("Set GITHUB_TOKEN.");
	process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors name only the status, never the path, so logs never show a project name.
async function gh(path, { allow202 = false, method = "GET", body } = {}) {
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(path.startsWith("http") ? path : API + path, {
			method,
			body: body && JSON.stringify(body),
			headers: {
				authorization: `Bearer ${TOKEN}`,
				accept: "application/vnd.github+json",
				"x-github-api-version": "2022-11-28",
				"user-agent": "commit-stats",
			},
		});
		if (res.status === 202 && allow202) return { status: 202 };
		if ((res.status === 403 || res.status === 429) && attempt < 5) {
			const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
			const wait = res.headers.get("retry-after")
				? Number(res.headers.get("retry-after")) * 1000
				: reset && res.headers.get("x-ratelimit-remaining") === "0" ? reset - Date.now() + 1000 : 0;
			if (wait > 0 && wait < 3_600_000) { await sleep(wait); continue; }
		}
		if (res.status >= 500 && attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
		if (!res.ok) return { status: res.status };
		return { status: res.status, body: await res.json(), link: res.headers.get("link") || "" };
	}
}

async function* pages(path) {
	let url = path + (path.includes("?") ? "&" : "?") + "per_page=100";
	while (url) {
		const res = await gh(url);
		if (!res.body) return;
		yield Array.isArray(res.body) ? res.body : res.body.items || [];
		url = res.link.match(/<([^>]+)>;\s*rel="next"/)?.[1];
	}
}

// ---------- which projects to look at ----------

const me = (await gh("/user")).body;
if (!me?.login) {
	console.error("The token can't read its own account.");
	process.exit(1);
}
const login = me.login;

const repos = new Map(); // full_name -> { fork, language, private }
const add = (r) => {
	if (r?.full_name && !repos.has(r.full_name))
		repos.set(r.full_name, { fork: !!r.fork, language: r.language || null, private: !!r.private });
};

for await (const page of pages("/user/repos?affiliation=owner,collaborator,organization_member"))
	page.forEach(add);
const accessible = repos.size;

// Projects outside the account, such as open source contributions.
const elsewhere = new Set();
for await (const page of pages(`/search/commits?q=${encodeURIComponent(`author:${login}`)}`))
	for (const c of page) if (!repos.has(c.repository?.full_name)) elsewhere.add(c.repository.full_name);
for await (const page of pages(`/search/issues?q=${encodeURIComponent(`type:pr is:merged author:${login}`)}`)) {
	for (const i of page) {
		const full = i.repository_url?.split("/repos/")[1];
		if (full && !repos.has(full)) elsewhere.add(full);
	}
}
for (const full of elsewhere) add((await gh(`/repos/${full}`)).body);

console.log(`Projects found: ${accessible} with access, ${repos.size - accessible} elsewhere.`);

// ---------- count ----------

// GitHub computes contributor stats in the background and answers 202 until
// they're ready, so keep asking for a while.
async function contributorStats(full) {
	for (let i = 0; i < 12; i++) {
		const res = await gh(`/repos/${full}/stats/contributors`, { allow202: true });
		if (res.status === 202) { await sleep(Math.min(2000 * (i + 1), 15000)); continue; }
		if (res.status === 204) return [];
		return res.body ?? null;
	}
	return null;
}

const weeks = new Map(); // week start (seconds) -> { c, a, d }
const languages = new Map();
let projects = 0, skippedForks = 0, unreadable = 0, commitsOnly = 0;

for (const [full, info] of repos) {
	if (info.fork) { skippedForks++; continue; }
	const stats = await contributorStats(full);
	if (!stats) { unreadable++; continue; }
	const mine = stats.find((s) => s.author?.login?.toLowerCase() === login.toLowerCase());

	let counted = 0;
	if (mine) {
		for (const w of mine.weeks) {
			if (!w.c && !w.a && !w.d) continue;
			const t = weeks.get(w.w) || { c: 0, a: 0, d: 0 };
			t.c += w.c; t.a += w.a; t.d += w.d;
			weeks.set(w.w, t);
		}
		counted = mine.total;
		// Very large projects report commits but no line counts.
		if (mine.total > 0 && mine.weeks.every((w) => !w.a && !w.d)) commitsOnly++;
	} else if (stats.length >= 100) {
		// Contributor stats stop at the top 100 people, so count commits directly.
		for await (const page of pages(`/repos/${full}/commits?author=${encodeURIComponent(login)}`)) {
			for (const c of page) {
				const when = Date.parse(c.commit?.author?.date || c.commit?.committer?.date);
				if (!when) continue;
				const d = new Date(when);
				d.setUTCHours(0, 0, 0, 0);
				d.setUTCDate(d.getUTCDate() - d.getUTCDay()); // weeks start on Sunday, like GitHub's
				const key = d.getTime() / 1000;
				const t = weeks.get(key) || { c: 0, a: 0, d: 0 };
				t.c++;
				weeks.set(key, t);
				counted++;
			}
		}
		if (counted) commitsOnly++;
	}
	if (counted) {
		projects++;
		if (info.language) languages.set(info.language, (languages.get(info.language) || 0) + 1);
	}
}

// ---------- pull requests ----------

// Search allows 30 requests a minute.
async function search(q, perPage = 1, page = 1) {
	await sleep(2100);
	const res = await gh(`/search/issues?q=${encodeURIComponent(q)}&per_page=${perPage}&page=${page}&sort=created&order=desc`);
	return res.body ?? { total_count: 0, items: [] };
}
const count = async (q) => (await search(q)).total_count;

const startYear = Math.min(
	new Date(me.created_at || Date.now()).getUTCFullYear(),
	...[...weeks.keys()].map((w) => new Date(w * 1000).getUTCFullYear()),
);
const thisYear = new Date().getUTCFullYear();
const who = `author:${login}`;

const prTotals = {
	opened: await count(`type:pr ${who}`),
	merged: await count(`type:pr ${who} is:merged`),
	open: await count(`type:pr ${who} is:open`),
	reviewed: await count(`type:pr reviewed-by:${login} -${who}`),
	issues: await count(`type:issue ${who}`),
};

const prYears = [];
const publicTitles = [];
const privateTitles = [];
const looksPrivate = (t) => BLOCK.some(([, re]) => re.test(t));
const prId = (i) => createHash("sha256").update(i.html_url).digest("hex").slice(0, 12);

// Splitting by year keeps each search under the 1,000 result cap.
async function mergedIn(year, visibility, keep) {
	const q = `type:pr ${who} is:merged is:${visibility} merged:${year}-01-01..${year}-12-31`;
	for (let page = 1; page <= SEARCH_LIMIT / 100; page++) {
		const res = await search(q, 100, page);
		for (const i of res.items) keep(i);
		if (res.items.length < 100) return;
	}
}

for (let y = startYear; y <= thisYear; y++) {
	const range = `${y}-01-01..${y}-12-31`;
	const opened = await count(`type:pr ${who} created:${range}`);
	const merged = await count(`type:pr ${who} is:merged merged:${range}`);
	if (opened || merged) prYears.push({ year: y, opened, merged });
	if (!merged) continue;
	await mergedIn(y, "public", (i) => {
		const title = i.title.trim();
		if (looksPrivate(title)) return;
		const [owner, name] = i.repository_url.split("/repos/")[1].split("/");
		publicTitles.push({
			title,
			// The account's own projects go by project name alone, so the page never shows the account name.
			project: owner.toLowerCase() === login.toLowerCase() ? name : `${owner}/${name}`,
			merged: (i.pull_request?.merged_at || i.closed_at).slice(0, 10),
		});
	});
	for (const visibility of ["private", "internal"])
		await mergedIn(y, visibility, (i) => {
			privateTitles.push({ id: prId(i), title: i.title.trim(), merged: (i.pull_request?.merged_at || i.closed_at).slice(0, 10) });
		});
}
publicTitles.sort((a, b) => b.merged.localeCompare(a.merged));
privateTitles.sort((a, b) => b.merged.localeCompare(a.merged));

// Private titles go to the private repository only, for review. Nothing here is printed.
let pendingSaved = false;
if (privateTitles.length) {
	const path = `/repos/${WORKLOG}/contents/prs/pending.json`;
	const current = await gh(path);
	const res = await gh(path, {
		method: "PUT",
		body: {
			message: "Update pending pull request titles",
			content: Buffer.from(JSON.stringify(privateTitles, null, 2) + "\n").toString("base64"),
			...(current.body?.sha ? { sha: current.body.sha } : {}),
		},
	});
	pendingSaved = res.status === 200 || res.status === 201;
	if (!pendingSaved) console.log(`Couldn't save private titles for review (status ${res.status}).`);
}
console.log(`Pull requests: ${prTotals.opened} opened, ${prTotals.merged} merged, ${publicTitles.length} public titles, ${privateTitles.length} private titles ${pendingSaved ? "sent for review" : "not saved"}.`);

// ---------- write ----------

const years = new Map();
let commits = 0, additions = 0, deletions = 0;
for (const [w, t] of weeks) {
	if (!t.c && !t.a && !t.d) continue;
	const y = new Date(w * 1000).getUTCFullYear();
	const yt = years.get(y) || { year: y, commits: 0, additions: 0, deletions: 0 };
	yt.commits += t.c; yt.additions += t.a; yt.deletions += t.d;
	years.set(y, yt);
	commits += t.c; additions += t.a; deletions += t.d;
}
const yearList = [...years.values()].sort((a, b) => a.year - b.year);
const activeWeeks = [...weeks.values()].filter((t) => t.c > 0).length;
const updated = new Date().toISOString().slice(0, 10);

const stats = {
	updated,
	totals: {
		commits, additions, deletions, net: additions - deletions,
		projects, activeWeeks, firstYear: yearList[0]?.year ?? null,
	},
	years: yearList,
	languages: [...languages].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 8).map(([name, projects]) => ({ name, projects })),
	pullRequests: {
		totals: prTotals,
		years: prYears,
		recent: publicTitles.slice(0, RECENT_PUBLIC),
	},
	coverage: { skippedForks, unreadable, commitsOnly, searchLimit: SEARCH_LIMIT },
};

const n = (x) => x.toLocaleString("en-US");
const md = `---
title: Commit stats
description: Every commit on GitHub, counted and updated every week.
date: 2026-12-16
updated: ${updated}
canonical: https://zack.md/stats.md
---

# Commit stats

Every commit on GitHub, across personal, work, and open source projects. A script recounts them every week.

| | |
| --- | ---: |
| Commits | ${n(commits)} |
| Lines added | ${n(additions)} |
| Lines removed | ${n(deletions)} |
| Net lines | ${n(additions - deletions)} |
| Projects | ${n(projects)} |
| Weeks with a commit | ${n(activeWeeks)} |
| First commit | ${stats.totals.firstYear ?? "None yet"} |

## By year

| Year | Commits | Added | Removed |
| --- | ---: | ---: | ---: |
${[...yearList].reverse().map((y) => `| ${y.year} | ${n(y.commits)} | ${n(y.additions)} | ${n(y.deletions)} |`).join("\n")}

## Languages

The main language of each project, by number of projects.

${stats.languages.map((l) => `- ${l.name}: ${n(l.projects)}`).join("\n") || "- None yet"}

## Pull requests

| | |
| --- | ---: |
| Opened | ${n(prTotals.opened)} |
| Merged | ${n(prTotals.merged)} |
| Still open | ${n(prTotals.open)} |
| Reviewed for others | ${n(prTotals.reviewed)} |
| Issues opened | ${n(prTotals.issues)} |

${prYears.length ? `| Year | Opened | Merged |
| --- | ---: | ---: |
${[...prYears].reverse().map((y) => `| ${y.year} | ${n(y.opened)} | ${n(y.merged)} |`).join("\n")}` : ""}

Titles of merged pull requests are on the [pull requests page](/prs).

## How it's counted

- Commits come from GitHub's contributor stats for each project's main branch, so work on other branches shows up once it's merged.
- Only commits GitHub links to the account count. Commits made under an email address the account doesn't list are missed.
- Forks are skipped so the same work isn't counted twice.${skippedForks ? ` That left out ${n(skippedForks)}.` : ""}
- GitHub doesn't give line counts for very large projects, or for people outside a project's top 100 contributors. ${commitsOnly ? `${n(commitsOnly)} ${commitsOnly === 1 ? "project adds" : "projects add"} commits but no lines here.` : "None of the projects here hit that limit."}
- Pull request counts come from GitHub search, which covers every project the account can see.
- Private and work projects add to the totals. Their names, commit messages, and code stay private. A pull request title from one only shows up after it passes a privacy check and gets approved by hand.

The raw numbers are in [stats.json](/stats.json).
`;

writeFileSync(join(OUT, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
writeFileSync(join(OUT, "stats.md"), md);
console.log(`Counted ${n(commits)} commits in ${n(projects)} projects (+${n(additions)} / -${n(deletions)}). Skipped ${skippedForks} forks, ${unreadable} unreadable, ${commitsOnly} without line counts.`);
