// Builds the site's pages from the files themselves:
//   - public/index.html, the homepage: the header, an empty timeline the Worker
//     fills in, and a dialog with the search and every folder as a row that
//     opens and closes, with its 5 newest files and "show more"
//   - public/<folder>/index.html for every folder, listing everything in it
//   - public/labels/<label>/index.html for every label in use, so a label on a
//     note links to everything else that carries it
//   - public/files.json, the same listing for agents, with each file's
//     backlinks: the other files that link to it
//   - public/search.json, a compact plain-text index for site search
//   - public/feed.xml and public/feed.json, Atom and JSON feeds of all files
//   - public/robots.txt and public/sitemap.xml, crawler hints and URL map
//   - public/.well-known/mcp/server-card.json, discovery card for the remote tool server
//   - public/js/site.<hash>.js from client/site.ts (the WebMCP tools and the
//     visit counter), and src/site.gen.ts so the Worker links the same script
//     and shares the site config from site.md
// Every page gets the same header, with the totals from public/stats.json when
// they've been counted. Visit counts are left empty here: the Worker fills
// them in as it serves each page.
// Folders are discovered by convention from public/: taxonomy domains first
// (if public/agents/taxonomy.md exists), then other content folders
// alphabetically, then agents/ and skills/. A file's address is its path under
// public/, nothing else.
// Usage: bun run index   (run after adding, moving or editing a file)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { esc, isoDate, splitFrontMatter, crumbUp, crumbHere, searchForm, renderPage } from "../src/shared.ts";
import { USAGE, usageHtml } from "../src/usage.ts";

const root = new URL("..", import.meta.url).pathname;
const pub = join(root, "public");
const NEWEST = 5;
const RESERVED_DIRS = new Set(["labels", "img", "js", "css", "fonts", "timeline", ".well-known", "skills", "curiosity"]);

const rfc3339 = (d) => (!d ? "" : /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00Z` : d);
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
	const tags = (Array.isArray(fm.labels) ? fm.labels : [])
		.map((l) => String(l).trim())
		.filter((l) => l && !l.startsWith("domain/"));
	return {
		title: String(fm.title ?? fm.name ?? (firstH1(body) || fallback)),
		path,
		description: String(fm.description ?? "").trim(),
		date,
		updated: isoDate(fm.updated ?? fm.metadata?.updated) || date,
		labels: tags.map(labelText),
		// The same labels in full (facet/value or flat), which is also their address under /labels/.
		tags,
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
const latestDate = (items) => items.map((it) => it.updated || it.date).filter(Boolean).sort().at(-1) ?? "";
for (const f of folders) {
	f.items.sort(newestFirst);
	// A folder was created with its oldest file and updated with its latest change.
	f.date = f.items.map((it) => it.date).filter(Boolean).sort()[0] ?? "";
	f.updated = latestDate(f.items);
}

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
const [PEEK, REVIEW, WEBMCP, SEARCH, TIMELINE] = await Promise.all([buildJs("peek"), buildJs("review"), buildJs("webmcp"), buildJs("search"), buildJs("timeline", { __LANES__: JSON.stringify(siteLanes) })]);
const SCRIPT = await buildJs("site", {
	__PEEK__: JSON.stringify(PEEK),
	__REVIEW__: JSON.stringify(REVIEW),
	__WEBMCP__: JSON.stringify(WEBMCP),
	__SEARCH__: JSON.stringify(SEARCH),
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
	? `<a class="stats-link" href="/metadata"><ul class="stats" data-stats><li><b>${n(stats.totals.commits)}</b> commits</li><li><b>${n(stats.pullRequests?.totals?.merged ?? 0)}</b> pull requests merged</li><li class="diff"><span class="add" title="lines added">+${n(stats.totals.additions)}</span> <span class="del" title="lines removed">−${n(stats.totals.deletions)}</span></li></ul>${usageHtml(USAGE)}</a>`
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
const buildingLine = siteBuilding.length
	? `<p class="building">${siteBuilding
		.map((b) => {
			const sw = b.swatches.length
				? `<span class="sw" aria-hidden="true">${b.swatches.map((c) => `<i style="background:${esc(c)}"></i>`).join("")}</span>`
				: "";
			const note = b.summary ? `<span class="bnote">${esc(b.summary)}</span>` : "";
			return `<a href="${esc(b.url)}">${sw}${esc(b.name)}${note}</a>`;
		})
		.join("")}</p>`
	: "";

const whoLines = [
	`<div class="who-head"><h1>${esc(SITE.name)}</h1><span class="presence" data-presence></span></div>`,
	statsLine,
	buildingLine,
].filter(Boolean);
const introAttr = avatarHtml ? "" : ` style="grid-template-columns:1fr"`;
const INTRO = `<header class="intro"${introAttr}>${avatarHtml}<div class="who">${whoLines.join("")}</div></header>`;

const SEARCH_FORM = searchForm({ host: SITE.host });
const COLS = `<div class="cols" aria-hidden="true"><span>Name</span><span>Created</span><span>Updated</span><span>Visits</span></div>`;
const TW = `<i class="tw" aria-hidden="true"></i>`;

const short = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const date = (cls, d, label) => d
	? `<time class="n ${cls}" datetime="${d}" data-s="${short(d)}" aria-label="${label} ${d}">${d}</time>`
	: `<span class="n ${cls}"></span>`;
// The Worker writes the count in as it serves the page. A folder's count is the sum of its files.
const visits = (key) => `<span class="n v" data-visits="${esc(key)}"></span>`;
const cells = (x, key) => `${date("c", x.date, "Created")}${date("u", x.updated, "Updated")}${visits(key)}`;

// The end of a name that must survive shortening: the file inside a folder, else the last word with the extension.
function cut(name) {
	const slash = name.lastIndexOf("/");
	if (slash >= 0) return [name.slice(0, slash + 1), name.slice(slash + 1)];
	const dot = name.lastIndexOf(".");
	const stem = name.slice(0, dot), ext = name.slice(dot);
	const dash = stem.lastIndexOf("-");
	if (dash >= 0 && stem.length - dash - 1 <= 8) return [stem.slice(0, dash + 1), stem.slice(dash + 1) + ext];
	return [stem, ext];
}
const nameIn = (it, folder) => it.path.slice(folder.length + 1);
const shortened = (cls, name) => { const [a, b] = cut(name); return `<span class="${cls}"><span class="a">${esc(a)}</span><span class="b">${esc(b)}</span></span>`; };

// On the homepage a file is its name alone, on one line.
const nameRow = (it, folder) => `<li><a class="file solo" href="/${esc(it.path)}" title="${esc(`${nameIn(it, folder)}: ${it.title}`)}">${shortened("name", nameIn(it, folder))}${cells(it, it.path)}</a></li>`;
// On a folder or label page a file is its title, its name, and its labels.
const fileRow = (it) => `<li><a class="file" href="/${esc(it.path)}"><span class="title">${esc(it.title)}</span>${shortened("fn", it.path.split("/").slice(1).join("/"))}${cells(it, it.path)}</a>${
	// Label links sit beside the row's own link, never inside it.
	it.tags.length ? `<p class="tags">${it.tags.map((l) => `<a href="/labels/${esc(l)}/">${esc(labelText(l))}</a>`).join("")}</p>` : ""
}</li>`;

const folderRow = (f) => `<details class="folder" open><summary class="dir">${TW}<span class="dname">${esc(f.name)}/</span>${cells(f, `${f.name}/`)}</summary><ul class="files">${f.items.slice(0, NEWEST).map((it) => nameRow(it, f.name)).join("")}<li><a class="more" href="/${esc(f.name)}/">show more<span class="visually-hidden"> in ${esc(f.name)}/</span><span class="arr" aria-hidden="true">→</span></a></li></ul></details>`;

const listPage = ({ title, about, canonical, crumbs, heading, lede, body }) => renderPage({
	site: SITE,
	title: `${title} · ${SITE.name}`,
	description: about || undefined,
	canonical,
	crumbs,
	script: SCRIPT,
	style: STYLE,
	body: [
		INTRO,
		`<h2 class="ftitle">${heading}</h2>`,
		lede ? `<p class="lede">${lede}</p>` : "",
		body,
	].filter(Boolean).join(""),
});
const fileTable = (items) => `${COLS}<ul class="files flat">${items.map(fileRow).join("")}</ul>`;

// ---------- homepage ----------

// The header turns into a bar as you scroll. A phone's bar gets its own row of projects, since the
// first set wraps onto more lines than the bar has room for.
const lineButtons = siteLanes.map((l, i) => `<button name="project" value="${esc(l.name)}" aria-pressed="false" data-lane="${i}"><i class="k${i}"></i>${esc(l.name)}</button>`).join("");
const lineForm = (cls) => `<form class="flt ${cls}" action="/build-log" aria-label="Show one project">${lineButtons}</form>`;
const HOME_HEAD = `<div class="hd"><span class="gl" aria-hidden="true"></span><header class="me">${avatarHtml}<div class="nm"><h1>${esc(SITE.name)}</h1><span class="presence" data-presence="short"></span></div>${statsLine}</header>${lineForm("all")}${lineForm("swipe")}<p class="wb m" data-week hidden></p></div>`;
const laneVars = siteLanes.map((l, i) => `--p${i}:${l.color}`).join(";");
const FILES_DIALOG = `<dialog class="files-dialog" id="files" aria-label="Files and search">${searchForm({ host: SITE.host, close: true })}<div class="listing">${COLS}<div class="tree">${folders.map(folderRow).join("")}</div></div></dialog>`;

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
	body: `<div class="tl-in" style="${esc(laneVars)};--lanes:${siteLanes.length}">${HOME_HEAD}<div class="days" data-timeline><p class="m"><a href="/build-log">build-log</a></p></div></div>${FILES_DIALOG}`,
}));

// ---------- folders ----------

const ROOT_CRUMB = crumbUp("/", SITE.host);
for (const f of folders) {
	writeFileSync(join(pub, f.name, "index.html"), listPage({
		title: `${f.name}/`, about: f.about, canonical: `${SITE.origin}/${f.name}/`,
		crumbs: `${ROOT_CRUMB}${crumbHere(f.name, true)}`,
		heading: `${esc(f.name)}/`, lede: f.about ? esc(f.about) : "", body: `${SEARCH_FORM}\n    ${fileTable(f.items)}`,
	}));
}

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

// ---------- search index and feeds ----------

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

const feedItems = [...all].sort(newestFirst);

writeJson(
	"search.json",
	feedItems.map((it) => ({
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

const siteUpdated = latestDate(feedItems);
const feedUpdated = rfc3339(siteUpdated) || `${new Date().toISOString().slice(0, 19)}Z`;
const atomEntries = feedItems.map((it) => {
	const url = `${SITE.origin}/${it.path}`;
	const lines = [
		"  <entry>",
		`    <id>${esc(url)}</id>`,
		`    <title>${esc(it.title)}</title>`,
		`    <link href="${esc(url)}" rel="alternate"/>`,
		it.date ? `    <published>${esc(rfc3339(it.date))}</published>` : "",
		`    <updated>${esc(rfc3339(it.updated || it.date) || feedUpdated)}</updated>`,
		it.description ? `    <summary>${esc(it.description)}</summary>` : "",
		"  </entry>",
	];
	return lines.filter(Boolean).join("\n");
});
writeFileSync(
	join(pub, "feed.xml"),
	[
		`<?xml version="1.0" encoding="utf-8"?>`,
		`<feed xmlns="http://www.w3.org/2005/Atom">`,
		`  <id>${esc(SITE.origin)}/</id>`,
		`  <title>${esc(SITE.name)}</title>`,
		`  <subtitle>${esc(SITE.description)}</subtitle>`,
		`  <link href="${esc(SITE.origin)}/" rel="alternate" type="text/html"/>`,
		`  <link href="${esc(SITE.origin)}/feed.xml" rel="self" type="application/atom+xml"/>`,
		`  <updated>${esc(feedUpdated)}</updated>`,
		`  <author><name>${esc(SITE.name)}</name></author>`,
		...atomEntries,
		`</feed>`,
		"",
	].join("\n"),
);

writeJson("feed.json", {
	version: "https://jsonfeed.org/version/1.1",
	title: SITE.name,
	home_page_url: `${SITE.origin}/`,
	feed_url: `${SITE.origin}/feed.json`,
	description: SITE.description,
	authors: [{ name: SITE.name, url: `${SITE.origin}/` }],
	items: feedItems.map((it) => ({
		id: `${SITE.origin}/${it.path}`,
		url: `${SITE.origin}/${it.path}`,
		title: it.title,
		...(it.description ? { summary: it.description } : {}),
		...(it.date ? { date_published: rfc3339(it.date) } : {}),
		...(it.updated ? { date_modified: rfc3339(it.updated) } : {}),
		...(it.labels.length ? { tags: it.labels } : {}),
	})),
});

// ---------- agent discovery: /llms.txt and /.well-known/ ----------

const llmsLines = [
	`# ${SITE.name}`,
	"",
	`> ${SITE.description} Any .md address returns raw Markdown when you ask for \`Accept: text/markdown\`.`,
	"",
	...folders.flatMap((f) => [
		`## ${f.name}/`,
		"",
		...(f.about ? [f.about, ""] : []),
		...f.items.map((it) => `- [${it.title}](${SITE.origin}/${it.path})`),
		"",
	]),
	"## Indexes",
	"",
	`- [All files](${SITE.origin}/files.json)`,
	`- [Search index](${SITE.origin}/search.json)`,
	`- [Site feed](${SITE.origin}/feed.xml)`,
	`- [Agent skills](${SITE.origin}/.well-known/agent-skills/index.json)`,
	`- [Skills list](${SITE.origin}/.well-known/skills/index.json)`,
	`- [Remote tool server](${SITE.origin}/mcp)`,
	`- [Server card](${SITE.origin}/.well-known/mcp/server-card.json)`,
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

// ---------- labels ----------

// One page per label in use, one per facet (for facet/value labels), and one for
// all of them, so every label is a link. What a label means comes from its row in
// the taxonomy when present; flat labels (without "/") work too.
const SAYS = {
	type: (m) => `Every note that ${m}.`,
	topic: (m) => `Every note about ${m}.`,
	stage: (m) => `Every note for this stage: ${m}.`,
	source: (m) => `Every note made from ${m}.`,
};
const byLabel = new Map();
for (const it of all) for (const l of it.tags) byLabel.set(l, [...(byLabel.get(l) ?? []), it]);
const labelsDir = join(pub, "labels");
rmSync(labelsDir, { recursive: true, force: true });
const facets = new Map();
const flatTags = [];
const ORDER = ["type", "topic", "stage", "source"];
const rank = (label) => {
	if (!label.includes("/")) return ORDER.length + 1;
	const i = ORDER.indexOf(label.split("/")[0]);
	return i >= 0 ? i : ORDER.length;
};
const sortedLabels = [...byLabel].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
for (const [label, items] of sortedLabels) {
	if (label.includes("/")) {
		const [facet, ...rest] = label.split("/");
		const value = rest.join("/");
		facets.set(facet, [...(facets.get(facet) ?? []), value]);
		const m = taxonomy.get(facet)?.get(value);
		const about = m && SAYS[facet] ? SAYS[facet](m) : `Every note labeled ${label}.`;
		mkdirSync(join(labelsDir, facet, value), { recursive: true });
		writeFileSync(join(labelsDir, facet, value, "index.html"), listPage({
			title: `labels/${label}/`, about, canonical: `${SITE.origin}/labels/${label}/`,
			crumbs: `${ROOT_CRUMB}${crumbUp("/labels/", "labels")}${crumbUp(`/labels/${facet}/`, facet)}${crumbHere(value, true)}`,
			// On the page, only what the label means; the "Every note ..." wording stays in the meta description.
			heading: `${esc(label)}/`, lede: m ? esc(`${m[0].toUpperCase()}${m.slice(1)}.`) : "", body: fileTable(items.sort(newestFirst)),
		}));
	} else {
		flatTags.push(label);
		const about = `Every note labeled ${label}.`;
		mkdirSync(join(labelsDir, label), { recursive: true });
		writeFileSync(join(labelsDir, label, "index.html"), listPage({
			title: `labels/${label}/`, about, canonical: `${SITE.origin}/labels/${label}/`,
			crumbs: `${ROOT_CRUMB}${crumbUp("/labels/", "labels")}${crumbHere(label, true)}`,
			heading: `${esc(label)}/`, body: fileTable(items.sort(newestFirst)),
		}));
	}
}
const tagList = (facet, values) => `<p class="tags">${values.map((v) => `<a href="/labels/${esc(facet)}/${esc(v)}/">${esc(v)}</a>`).join("")}</p>`;
const flatTagList = (values) => `<p class="tags">${values.map((v) => `<a href="/labels/${esc(v)}/">${esc(v)}</a>`).join("")}</p>`;
for (const [facet, values] of facets) {
	writeFileSync(join(labelsDir, facet, "index.html"), listPage({
		title: `labels/${facet}/`, about: `Every ${facet} label in use on ${SITE.host}.`, canonical: `${SITE.origin}/labels/${facet}/`,
		crumbs: `${ROOT_CRUMB}${crumbUp("/labels/", "labels")}${crumbHere(facet, true)}`,
		heading: `labels/${esc(facet)}/`, body: tagList(facet, values),
	}));
}
if (facets.size || flatTags.length) {
	const sections = [
		...[...facets].map(([facet, values]) => `<h3 class="facet"><a href="/labels/${esc(facet)}/">${esc(facet)}/</a></h3>\n    ${tagList(facet, values)}`),
		...(flatTags.length ? [facets.size ? `<h3 class="facet">tags</h3>\n    ${flatTagList(flatTags)}` : flatTagList(flatTags)] : []),
	];
	const aboutText = facets.size ? `Every label in use on ${SITE.host}, grouped by kind.` : `Every label in use on ${SITE.host}.`;
	writeFileSync(join(labelsDir, "index.html"), listPage({
		title: "labels/", about: aboutText, canonical: `${SITE.origin}/labels/`,
		crumbs: `${ROOT_CRUMB}${crumbHere("labels", true)}`,
		heading: "labels/",
		body: sections.join("\n    "),
	}));
}

// ---------- robots.txt and sitemap.xml ----------

writeFileSync(
	join(pub, "robots.txt"),
	`User-agent: *\nAllow: /\nSitemap: ${SITE.origin}/sitemap.xml\n# Agent index: ${SITE.origin}/llms.txt\n`,
);

const sitemapUrls = [
	{ loc: `${SITE.origin}/`, lastmod: siteUpdated },
	...(existsSync(join(pub, "curiosity/index.html")) ? [{ loc: `${SITE.origin}/curiosity/` }] : []),
	...folders.map((f) => ({ loc: `${SITE.origin}/${f.name}/`, lastmod: f.updated || f.date })),
	...((facets.size || flatTags.length) ? [{ loc: `${SITE.origin}/labels/`, lastmod: latestDate(all.filter((it) => it.tags.length)) }] : []),
	...[...facets.keys()].map((facet) => ({
		loc: `${SITE.origin}/labels/${facet}/`,
		lastmod: latestDate(all.filter((it) => it.tags.some((t) => t.startsWith(`${facet}/`)))),
	})),
	...sortedLabels.map(([label, items]) => ({ loc: `${SITE.origin}/labels/${label}/`, lastmod: latestDate(items) })),
	...feedItems.map((it) => ({ loc: `${SITE.origin}/${it.path}`, lastmod: it.updated || it.date })),
];
writeFileSync(
	join(pub, "sitemap.xml"),
	[
		`<?xml version="1.0" encoding="utf-8"?>`,
		`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
		...sitemapUrls.map(({ loc, lastmod }) =>
			`  <url><loc>${esc(loc)}</loc>${lastmod ? `<lastmod>${esc(lastmod)}</lastmod>` : ""}</url>`),
		`</urlset>`,
		"",
	].join("\n"),
);

console.log(`Built the homepage, ${byLabel.size} label pages and ${folders.length} folders: ${folders.map((f) => `${f.name}/ (${f.items.length})`).join(", ")}; client ${SCRIPT}${stats ? "" : "; no stats.json yet, so no stats line"}`);
