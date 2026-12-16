// Counts every commit a GitHub account has made and writes the totals to
// public/stats.json and as one line under the name on the homepage.
//
// Usage: GITHUB_TOKEN=... bun scripts/commit-stats.mjs
//
// It also counts pull requests opened, merged, and reviewed.
//
// The token decides what gets counted. A classic token with the `repo` and
// `read:org` scopes (authorized for single sign-on in any organization that
// asks for it) sees private and work projects too.
//
// Privacy: only totals are written or printed. Project names, commit
// messages, and code never leave this script, so its output is safe to
// publish and its logs are safe to show in a public Actions run.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API = process.env.GITHUB_API || "https://api.github.com";
const TOKEN = process.env.GITHUB_TOKEN;
const ROOT = new URL("..", import.meta.url).pathname;
const OUT = process.env.STATS_OUT || join(ROOT, "public");
const SEARCH_LIMIT = 1000; // GitHub search never returns more than this

if (!TOKEN) {
	console.error("Set GITHUB_TOKEN.");
	process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors name only the status, never the path, so logs never show a project name.
async function gh(path, { allow202 = false } = {}) {
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(path.startsWith("http") ? path : API + path, {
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
for (let y = startYear; y <= thisYear; y++) {
	const range = `${y}-01-01..${y}-12-31`;
	const opened = await count(`type:pr ${who} created:${range}`);
	const merged = await count(`type:pr ${who} is:merged merged:${range}`);
	if (opened || merged) prYears.push({ year: y, opened, merged });
}
console.log(`Pull requests: ${prTotals.opened} opened, ${prTotals.merged} merged.`);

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
	},
	coverage: { skippedForks, unreadable, commitsOnly, searchLimit: SEARCH_LIMIT },
};

const n = (x) => x.toLocaleString("en-US");

writeFileSync(join(OUT, "stats.json"), JSON.stringify(stats, null, 2) + "\n");

// Totals under the name on the homepage, between the stats markers.
const indexPath = join(OUT, "index.html");
try {
	const index = readFileSync(indexPath, "utf8");
	const line = `<p class="meta">${n(commits)} commits · ${n(prTotals.merged)} pull requests merged · <span class="diff"><span class="add" title="lines added">+${n(additions)}</span> <span class="del" title="lines removed">−${n(deletions)}</span></span></p>`;
	writeFileSync(indexPath, index.replace(/<!-- stats -->[\s\S]*?<!-- \/stats -->/, `<!-- stats -->${line}<!-- /stats -->`));
} catch {}
console.log(`Counted ${n(commits)} commits in ${n(projects)} projects (+${n(additions)} / -${n(deletions)}). Skipped ${skippedForks} forks, ${unreadable} unreadable, ${commitsOnly} without line counts.`);
