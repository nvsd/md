// Builds the site from the files themselves. It has two pages, the homepage and
// /build-log, and the skills and agent rules are hosted for agents without a link
// from either:
//   - public/index.html, the homepage: the header and an empty timeline the
//     Worker fills in (the Worker draws /build-log by itself)
//   - public/files.json and public/search.json, what the tool server at /mcp
//     lists, reads, and searches, with each file's backlinks
//   - public/llms.txt, public/robots.txt, and public/sitemap.xml, which name the
//     two pages and nothing else
//   - public/.well-known/, where agents find the skills and the tool server
//   - public/js/site.<hash>.js from client/site.ts, and src/site.gen.ts so the
//     Worker links the same script and shares the site config from site.md
// Files are found by convention from public/: taxonomy domains first (if
// public/agents/taxonomy.md exists), then other content folders alphabetically,
// then agents/ and skills/. A file's address is its path under public/.
// Usage: bun run index   (run after adding, moving or editing a file)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { esc, isoDate, splitFrontMatter, crumbHere, renderPage } from "../src/shared.ts";
import { USAGE, usageHtml } from "../src/usage.ts";

const root = new URL("..", import.meta.url).pathname;
const pub = join(root, "public");
const RESERVED_DIRS = new Set(["img", "js", "css", "fonts", "timeline", ".well-known", "skills"]);

const n = (x) => x.toLocaleString("en-US");
const writeJson = (rel, data, indent = 2) => {
	const file = join(pub, rel);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(data, null, indent) + "\n");
};

// ---------- site config from site.md ----------

const { meta: siteMeta } = splitFrontMatter(readFileSync(join(root, "site.md"), "utf8"));
const siteName = String(siteMeta.name ?? "").trim();
const siteHost = String(siteMeta.host ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
if (!siteName || !siteHost) throw new Error("site.md must define name and host");

const siteOrigin = `https://${siteHost}`;
const siteDescription = String(siteMeta.description ?? "").trim() || `${siteName}'s site.`;
const siteLinks = Array.isArray(siteMeta.links)
	? siteMeta.links
		.filter((l) => l && typeof l === "object" && l.label && l.url)
		.map((l) => ({ label: String(l.label), url: String(l.url) }))
	: [];
const siteBuilding = Array.isArray(siteMeta.building)
	? siteMeta.building
		.filter((b) => b && typeof b === "object" && b.name && b.url)
		.map((b) => ({
			name: String(b.name),
			url: String(b.url),
			swatches: Array.isArray(b.swatches) ? b.swatches.map(String) : [],
		}))
	: [];
const hashRepo = (name) => createHash("sha256").update(name.toLowerCase()).digest("hex").slice(0, 16);
const siteLanes = Array.isArray(siteMeta.lanes)
	? siteMeta.lanes
		.filter((l) => l && typeof l === "object" && l.name && l.color)
		.map((l) => {
			// The stats ledger knows a repository only by the hash of its name, as in scripts/commit-stats.mjs.
			const ledger = [...(l.repo ? [hashRepo(String(l.repo))] : []), ...(Array.isArray(l.ledger) ? l.ledger.map(String) : [])];
			return { name: String(l.name), color: String(l.color), ...(l.repo ? { repo: String(l.repo) } : {}), ...(ledger.length ? { ledger } : {}) };
		})
	: [];
const siteAvatar = siteMeta.avatar ?? null;
const hasVoice = existsSync(join(pub, "agents/voice.md"));
const hasStats = existsSync(join(pub, "stats.json"));

const SITE = {
	name: siteName,
	host: siteHost,
	origin: siteOrigin,
	description: siteDescription,
	links: siteLinks,
	building: siteBuilding.map(({ name, url }) => ({ name, url })),
	lanes: siteLanes,
	hasVoice,
	hasStats,
};

// ---------- taxonomy (optional) ----------

// Domain descriptions and label meanings come from the taxonomy tables when present,
// so folders and labels never drift apart.
const taxonomyPath = join(pub, "agents/taxonomy.md");
const hasTaxonomy = existsSync(taxonomyPath);
const taxonomy = new Map();
if (hasTaxonomy) {
	let facet = null;
	for (const line of readFileSync(taxonomyPath, "utf8").split("\n")) {
		const h = line.match(/^### (\S+)$/);
		if (h) { facet = h[1]; taxonomy.set(facet, new Map()); continue; }
		if (line.startsWith("## ")) { facet = null; continue; }
		const row = facet && line.match(/^\| `([a-z0-9-]+)` \| (.+) \|$/);
		if (row) taxonomy.get(facet).set(row[1], row[2].trim());
	}
}
const domains = [...(taxonomy.get("domain") ?? [])].map(([value, covers]) => ({ value, covers }));
const sentence = (s) => `${s[0].toUpperCase()}${s.slice(1).replace(/\.?$/, ".")}`;
const domainAbout = new Map(domains.map((d) => [d.value, sentence(d.covers)]));

const firstH1 = (body) => {
	const m = body.match(/^#\s+(.+?)\s*$/m);
	return m ? m[1].replace(/\s+#+\s*$/, "").trim() : "";
};
const labelText = (l) => (l.includes("/") ? l.split("/").slice(1).join("/") : l);

const item = (path, fm, body, fallback) => {
	const date = isoDate(fm.date ?? fm.metadata?.date);
	const labels = (Array.isArray(fm.labels) ? fm.labels : [])
		.map((l) => String(l).trim())
		.filter((l) => l && !l.startsWith("domain/"));
	return {
		title: String(fm.title ?? fm.name ?? (firstH1(body) || fallback)),
		path,
		description: String(fm.description ?? "").trim(),
		date,
		updated: isoDate(fm.updated ?? fm.metadata?.updated) || date,
		labels: labels.map(labelText),
		body,
	};
};

const notesIn = (dir) =>
	readdirSync(join(pub, dir))
		.filter((f) => f.endsWith(".md") && f !== "index.md")
		.map((f) => {
			const { meta, body } = splitFrontMatter(readFileSync(join(pub, dir, f), "utf8"));
			return item(`${dir}/${f}`, meta, body, f);
		});

const folderMeta = (dir) => {
	const indexMd = join(pub, dir, "index.md");
	if (!existsSync(indexMd)) return {};
	return splitFrontMatter(readFileSync(indexMd, "utf8")).meta;
};

const folderAbout = (dir) => {
	const fmDesc = String(folderMeta(dir).description ?? "").trim();
	if (fmDesc) return fmDesc;
	if (domainAbout.has(dir)) return domainAbout.get(dir);
	if (dir === "agents") return "Rules for AI agents.";
	if (dir === "skills") return "Instructions an agent can load to do one job well.";
	return "";
};

// ---------- folder discovery ----------

const pubDirs = readdirSync(pub, { withFileTypes: true })
	.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !RESERVED_DIRS.has(e.name))
	.map((e) => e.name);

const folders = [];
const added = new Set();

// 1. Taxonomy domains in taxonomy order
for (const { value } of domains) {
	if (!pubDirs.includes(value)) continue;
	const items = notesIn(value);
	if (items.length) {
		folders.push({ name: value, about: folderAbout(value), items });
		added.add(value);
	}
}

// 2. Any other content folders alphabetically (excluding agents, added after)
for (const dir of pubDirs.filter((d) => d !== "agents" && !added.has(d)).sort()) {
	const items = notesIn(dir);
	if (items.length) {
		folders.push({ name: dir, about: folderAbout(dir), items });
		added.add(dir);
	}
}

// 3. agents/ (if present and non-empty)
if (pubDirs.includes("agents")) {
	const items = notesIn("agents");
	if (items.length) {
		folders.push({ name: "agents", about: folderAbout("agents"), items });
		added.add("agents");
	}
}

// 4. skills/ (if present and has */SKILL.md)
function listFiles(dir, prefix = "") {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel));
		else out.push(rel);
	}
	return out.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
}

const skillsDir = join(pub, "skills");
const skillEntries = existsSync(skillsDir)
	? readdirSync(skillsDir)
		.filter((d) => statSync(join(skillsDir, d)).isDirectory() && existsSync(join(skillsDir, d, "SKILL.md")))
		.sort()
		.map((dir) => {
			const raw = readFileSync(join(skillsDir, dir, "SKILL.md"), "utf8");
			const { meta: fm, body } = splitFrontMatter(raw);
			return {
				dir,
				name: String(fm.name ?? dir),
				description: String(fm.description ?? "").trim().slice(0, 1024),
				digest: "sha256:" + new Bun.CryptoHasher("sha256").update(raw).digest("hex"),
				files: listFiles(join(skillsDir, dir)),
				item: item(`skills/${dir}/SKILL.md`, fm, body, dir),
			};
		})
	: [];

if (skillEntries.length) {
	folders.push({
		name: "skills",
		about: folderAbout("skills"),
		items: skillEntries.map((s) => s.item),
	});
}

const newestFirst = (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
for (const f of folders) f.items.sort(newestFirst);

// ---------- pictures on the timeline ----------

// public/timeline/<date>-<slug>.md: a title, the project, when it was made, and one or two pictures.
const imageSize = async (src) => {
	const file = join(pub, src);
	if (!src.startsWith("/img/") || !existsSync(file)) throw new Error(`timeline picture not found: ${src}`);
	const { width, height } = await new Bun.Image(file).metadata();
	return { width, height };
};
const timelineDir = join(pub, "timeline");
const SHOTS = existsSync(timelineDir)
	? await Promise.all(readdirSync(timelineDir).filter((f) => f.endsWith(".md")).sort().map(async (f) => {
		const { meta } = splitFrontMatter(readFileSync(join(timelineDir, f), "utf8"));
		const at = new Date(meta.at ?? "");
		if (!meta.title || Number.isNaN(at.getTime())) throw new Error(`timeline/${f}: needs a title and a time (at)`);
		if (!siteLanes.some((l) => l.name === meta.project)) throw new Error(`timeline/${f}: "${meta.project}" isn't a line in site.md`);
		const images = Array.isArray(meta.images) ? meta.images : [];
		if (images.length < 1 || images.length > 2 || images.some((g) => !g?.src || !g?.alt)) throw new Error(`timeline/${f}: needs one or two images, each with src and alt`);
		return {
			title: String(meta.title), project: String(meta.project), at: at.toISOString(),
			images: await Promise.all(images.map(async (g) => {
				const size = await imageSize(String(g.src));
				if (g.dark) await imageSize(String(g.dark));
				return { src: String(g.src), ...(g.dark ? { dark: String(g.dark) } : {}), ...size, alt: String(g.alt) };
			})),
		};
	}))
	: [];

// ---------- client & CSS bundles and src/site.gen.ts ----------

// Lossless CSS minifier that preserves modern CSS (light-dark(), @view-transition, @starting-style, nesting, calc(), data URIs).
function minifyCss(src) {
	const saved = [];
	const out = src
		.replace(/\/\*[\s\S]*?\*\/|url\((?:"[^"]*"|'[^']*'|[^)]*)\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) =>
			m.startsWith("/*") ? "" : `\u0000${saved.push(m) - 1}\u0000`,
		)
		.replace(/\s+/g, " ")
		.replace(/\s*([{};,>~])\s*/g, "$1")
		.replace(/:\s+/g, ":")
		.replace(/;}/g, "}")
		.trim();
	return out.replace(/\u0000(\d+)\u0000/g, (_, i) => saved[Number(i)]);
}

// The client script + lazy chunks, named by content so browsers cache them forever.
const jsDir = join(pub, "js");
if (existsSync(jsDir)) for (const f of readdirSync(jsDir)) if (f.endsWith(".js")) rmSync(join(jsDir, f));
async function buildJs(name, define) {
	const res = await Bun.build({
		entrypoints: [join(root, `client/${name}.ts`)],
		minify: true,
		target: "browser",
		format: "esm",
		external: ["/js/*"],
		...(define ? { define } : {}),
	});
	if (!res.success) throw new AggregateError(res.logs, `client build failed: ${name}`);
	const text = await res.outputs[0].text();
	const h = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 10);
	const file = `${name}.${h}.js`;
	await Bun.write(join(jsDir, file), text);
	return `/js/${file}`;
}
const [REVIEW, WEBMCP, TIMELINE] = await Promise.all([buildJs("review"), buildJs("webmcp"), buildJs("timeline", { __LANES__: JSON.stringify(siteLanes) })]);
const SCRIPT = await buildJs("site", {
	__REVIEW__: JSON.stringify(REVIEW),
	__WEBMCP__: JSON.stringify(WEBMCP),
	__TIMELINE__: JSON.stringify(TIMELINE),
});

// The stylesheet, minified and named by its content so browsers cache it forever.
const cssMin = minifyCss(readFileSync(join(pub, "style.css"), "utf8"));
const cssHash = new Bun.CryptoHasher("sha256").update(cssMin).digest("hex").slice(0, 10);
const cssDir = join(pub, "css");
if (existsSync(cssDir)) for (const f of readdirSync(cssDir)) if (/^style\.[0-9a-f]+\.css$/.test(f)) rmSync(join(cssDir, f));
await Bun.write(join(cssDir, `style.${cssHash}.css`), cssMin);
const STYLE = `/css/style.${cssHash}.css`;

writeFileSync(
	join(root, "src/site.gen.ts"),
	`// Written by \`bun run index\`: what every page links, so the Worker's pages match the built ones.
import type { SiteConfig } from "./shared";
import type { Shot } from "./timeline";
export const SCRIPT = ${JSON.stringify(SCRIPT)};
export const STYLE = ${JSON.stringify(STYLE)};
export const SITE: SiteConfig = ${JSON.stringify(SITE, null, 2)};
export const SHOTS: Shot[] = ${JSON.stringify(SHOTS, null, 2)};
`,
);

// ---------- shared pieces ----------

const statsPath = join(pub, "stats.json");
const stats = hasStats ? JSON.parse(readFileSync(statsPath, "utf8")) : null;
// Until the totals have been counted the header simply has no stats line.
const statsLine = stats
	? `<div class="totals"><ul class="stats" data-stats><li><b>${n(stats.totals.commits)}</b> commits</li><li><b>${n(stats.pullRequests?.totals?.merged ?? 0)}</b> pull requests merged</li><li class="diff"><span class="add" title="lines added">+${n(stats.totals.additions)}</span> <span class="del" title="lines removed">−${n(stats.totals.deletions)}</span></li></ul>${usageHtml(USAGE)}</div>`
	: "";

function renderAvatar(avatar) {
	if (!avatar) return "";
	if (typeof avatar === "string") {
		const src = avatar.trim();
		if (!src) return "";
		return `<img class="avatar" src="${esc(src)}" width="72" height="72" alt="${esc(SITE.name)}" decoding="async" fetchpriority="high">`;
	}
	if (typeof avatar === "object" && avatar.src) {
		const alt = esc(avatar.alt ? String(avatar.alt) : SITE.name);
		const srcsetAttr = avatar.srcset ? ` srcset="${esc(String(avatar.srcset))}"` : "";
		const img = `<img class="avatar" src="${esc(String(avatar.src))}"${srcsetAttr} width="72" height="72" alt="${alt}" decoding="async" fetchpriority="high">`;
		if (Array.isArray(avatar.sources) && avatar.sources.length) {
			const sources = avatar.sources
				.filter((s) => s && s.type && s.srcset)
				.map((s) => `<source type="${esc(String(s.type))}" srcset="${esc(String(s.srcset))}">`)
				.join("");
			if (sources) return `<picture>${sources}${img}</picture>`;
		}
		return img;
	}
	return "";
}

const avatarHtml = renderAvatar(siteAvatar);
// ---------- homepage ----------

// The header turns into a bar as you scroll. A phone's bar gets its own row of projects, since the
// first set wraps onto more lines than the bar has room for.
const lineButtons = siteLanes.map((l, i) => `<button name="project" value="${esc(l.name)}" aria-pressed="false" data-lane="${i}"><i class="k${i}"></i>${esc(l.name)}</button>`).join("");
const lineForm = (cls) => `<form class="flt ${cls}" action="/build-log" aria-label="Show one project">${lineButtons}</form>`;
const HOME_HEAD = `<div class="hd"><span class="gl" aria-hidden="true"></span><header class="me">${avatarHtml}<div class="nm"><h1>${esc(SITE.name)}</h1><span class="presence" data-presence="short"></span></div>${statsLine}</header>${lineForm("all")}${lineForm("swipe")}<p class="wb m" data-week hidden></p></div>`;
const laneVars = siteLanes.map((l, i) => `--p${i}:${l.color}`).join(";");
function resolveOgImage(avatar) {
	if (!avatar) return null;
	let src = "";
	let width = null;
	let height = null;
	let alt = SITE.name;
	if (typeof avatar === "string") {
		src = avatar.trim();
	} else if (typeof avatar === "object") {
		if (avatar.alt) alt = String(avatar.alt);
		if (avatar.og && typeof avatar.og === "object" && avatar.og.src) {
			src = String(avatar.og.src).trim();
			width = avatar.og.width ?? null;
			height = avatar.og.height ?? null;
			if (avatar.og.alt) alt = String(avatar.og.alt);
		} else if (typeof avatar.og === "string" && avatar.og.trim()) {
			src = avatar.og.trim();
		} else if (avatar.src) {
			src = String(avatar.src).trim();
		}
	}
	if (!src) return null;
	const url = /^https?:\/\//.test(src) ? src : `${SITE.origin}${src.startsWith("/") ? "" : "/"}${src}`;
	return { url, width, height, alt };
}

const ogImg = resolveOgImage(siteAvatar);
const personJsonLd = {
	"@context": "https://schema.org",
	"@type": "Person",
	name: SITE.name,
	url: SITE.origin,
	...(ogImg ? { image: ogImg.url } : {}),
	...(SITE.links.length ? { sameAs: SITE.links.map((l) => l.url) } : {}),
};

const OG = [
	`<meta property="og:url" content="${esc(SITE.origin)}/">`,
	...(ogImg
		? [
			`<meta property="og:image" content="${esc(ogImg.url)}">`,
			...(ogImg.width ? [`<meta property="og:image:width" content="${esc(String(ogImg.width))}">`] : []),
			...(ogImg.height ? [`<meta property="og:image:height" content="${esc(String(ogImg.height))}">`] : []),
			`<meta property="og:image:alt" content="${esc(ogImg.alt)}">`,
		]
		: []),
	`<script type="application/ld+json">${JSON.stringify(personJsonLd)}</script>`,
].join("");

writeFileSync(join(pub, "index.html"), renderPage({
	site: SITE,
	title: SITE.name,
	description: SITE.description,
	canonical: `${SITE.origin}/`,
	crumbs: crumbHere(SITE.host, true),
	script: SCRIPT,
	style: STYLE,
	extraHead: OG,
	mainClass: "tl",
	body: `<div class="tl-in" style="${esc(laneVars)};--lanes:${siteLanes.length}">${HOME_HEAD}<div class="days" data-timeline><p class="m"><a href="/build-log">build-log</a></p></div></div>`,
}));

// ---------- backlinks and files.json ----------

// For each file, the other files whose text links to it. Links can be
// absolute (/agents/voice.md, https://example.com/agents/voice.md) or relative.
const all = folders.flatMap((f) => f.items);
const byPath = new Map(all.map((it) => [it.path, it]));
for (const it of all) it.backlinks = [];
for (const from of all) {
	const targets = new Set();
	for (const [, href] of from.body.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
		let url;
		try { url = new URL(href, `${SITE.origin}/${from.path}`); } catch { continue; }
		if (url.hostname !== SITE.host) continue;
		const to = decodeURIComponent(url.pathname).replace(/^\/+/, "");
		if (to !== from.path && byPath.has(to)) targets.add(to);
	}
	for (const to of targets) byPath.get(to).backlinks.push({ title: from.title, path: from.path });
}
for (const it of all) it.backlinks.sort((a, b) => a.title.localeCompare(b.title));

writeJson("files.json", folders.map((f) => ({
	name: f.name, about: f.about,
	files: f.items.map(({ title, path, date, updated, labels, backlinks }) => ({ title, path, date, updated, labels, backlinks })),
})));

// ---------- search index ----------

const plainText = (md) =>
	md
		.replace(/^```[^\n]*$/gm, "")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
		.replace(/^\s*\[[^\]]+\]:\s+\S+.*$/gm, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^>\s?/gm, "")
		.replace(/^[-*_]{3,}\s*$/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/[*_~]+/g, "")
		.replace(/\|/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 4000);

writeJson(
	"search.json",
	[...all].sort(newestFirst).map((it) => ({
		path: it.path,
		folder: it.path.split("/")[0],
		title: it.title,
		description: it.description,
		date: it.date,
		updated: it.updated,
		labels: it.labels,
		text: plainText(it.body),
	})),
	0,
);

// ---------- agent discovery: /llms.txt and /.well-known/ ----------

// The pages a visitor can open. Agents find the skills through /.well-known/ and /mcp.
const PAGES = [["Timeline", "/"], ["Build log", "/build-log"]];
const llmsLines = [
	`# ${SITE.name}`,
	"",
	`> ${SITE.description}`,
	"",
	...PAGES.map(([title, path]) => `- [${title}](${SITE.origin}${path})`),
	"",
];
writeFileSync(join(pub, "llms.txt"), llmsLines.join("\n"));

writeJson(".well-known/agent-skills/index.json", {
	$schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
	skills: skillEntries.map(({ dir, name, description, digest }) => ({
		name,
		type: "skill-md",
		description,
		url: `/skills/${dir}/SKILL.md`,
		digest,
	})),
});

writeJson(".well-known/skills/index.json", {
	skills: skillEntries.map(({ name, description, files }) => ({ name, description, files })),
});

writeJson(".well-known/mcp/server-card.json", {
	serverInfo: {
		name: SITE.host,
		version: "1.0.0",
	},
	description: `Read-only access to notes, agent rules, skills${SITE.hasStats ? ", and site stats" : ""} on ${SITE.host}.`,
	endpoint: `${SITE.origin}/mcp`,
	transport: {
		type: "streamable-http",
		url: `${SITE.origin}/mcp`,
	},
	capabilities: {
		tools: {},
		resources: {},
		prompts: {},
	},
	authentication: {
		required: false,
	},
});

// ---------- robots.txt and sitemap.xml ----------

writeFileSync(
	join(pub, "robots.txt"),
	`User-agent: *\nAllow: /\nSitemap: ${SITE.origin}/sitemap.xml\n`,
);

writeFileSync(
	join(pub, "sitemap.xml"),
	[
		`<?xml version="1.0" encoding="utf-8"?>`,
		`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
		...PAGES.map(([, path]) => `  <url><loc>${esc(SITE.origin + path)}</loc></url>`),
		`</urlset>`,
		"",
	].join("\n"),
);

console.log(`Built the homepage and listed for agents: ${folders.map((f) => `${f.name}/ (${f.items.length})`).join(", ")}; client ${SCRIPT}${stats ? "" : "; no stats.json yet, so no stats line"}`);
