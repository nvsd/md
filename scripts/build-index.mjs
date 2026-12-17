// Builds the site's pages from the files themselves:
//   - public/index.html, the homepage: the header, then every folder as a row
//     that opens and closes, with its 5 newest files and "show more"
//   - public/<folder>/index.html for every folder, listing everything in it
//   - public/labels/<facet>/<value>/index.html for every label in use, so a
//     label on a note links to everything else that carries it
//   - public/files.json, the same listing for agents, with each file's
//     backlinks: the other files that link to it
//   - public/js/site.<hash>.js from client/site.ts (the WebMCP tools and the
//     visit counter), and src/site.gen.ts so the Worker links the same script
// Every page gets the same header, with the totals from public/stats.json when
// they've been counted. Visit counts are left empty here: the Worker fills
// them in as it serves each page.
// Folders are each domain from the taxonomy that has notes, then agents/ and
// skills/. A file's address is its path under public/, nothing else.
// Usage: bun run index   (run after adding, moving or editing a file)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const root = new URL("..", import.meta.url).pathname;
const pub = join(root, "public");
const NEWEST = 5;

function frontMatter(text) {
	const m = text.match(/^---\n([\s\S]*?)\n---\n/);
	return m ? parse(m[1]) ?? {} : {};
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d) : "");
const n = (x) => x.toLocaleString("en-US");

// Domain descriptions come from the taxonomy table, so folders and labels never drift apart.
const taxonomy = readFileSync(join(pub, "agents/taxonomy.md"), "utf8");
const domainSection = taxonomy.split("### domain")[1].split("###")[0];
const domains = [...domainSection.matchAll(/^\| `([a-z0-9-]+)` \| (.+) \|$/gm)].map(([, value, covers]) => ({ value, covers }));
const sentence = (s) => `${s[0].toUpperCase()}${s.slice(1).replace(/\.?$/, ".")}`;

const item = (path, fm, fallback) => {
	const date = iso(fm.date ?? fm.metadata?.date);
	return {
		title: String(fm.title ?? fm.name ?? fallback),
		path,
		date,
		updated: iso(fm.updated ?? fm.metadata?.updated) || date,
		labels: (fm.labels ?? []).filter((l) => !String(l).startsWith("domain/")).map((l) => String(l).split("/")[1]),
		// The same labels in full, facet/value, which is also their address under /labels/.
		tags: (fm.labels ?? []).map(String).filter((l) => !l.startsWith("domain/")),
	};
};
const notesIn = (dir) =>
	readdirSync(join(pub, dir)).filter((f) => f.endsWith(".md")).map((f) => item(`${dir}/${f}`, frontMatter(readFileSync(join(pub, dir, f), "utf8")), f));

const folders = [];
for (const { value, covers } of domains) {
	if (!existsSync(join(pub, value))) continue;
	const items = notesIn(value);
	if (items.length) folders.push({ name: value, about: sentence(covers), items });
}
folders.push({ name: "agents", about: "Rules for AI agents that write or work for Zack.", items: notesIn("agents") });
folders.push({
	name: "skills",
	about: "Instructions an agent can load to do one job well.",
	items: readdirSync(join(pub, "skills"))
		.filter((d) => statSync(join(pub, "skills", d)).isDirectory() && existsSync(join(pub, "skills", d, "SKILL.md")))
		.map((d) => item(`skills/${d}/SKILL.md`, frontMatter(readFileSync(join(pub, "skills", d, "SKILL.md"), "utf8")), d)),
});
const newestFirst = (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
for (const f of folders) {
	f.items.sort(newestFirst);
	// A folder was created with its oldest file and updated with its latest change.
	f.date = f.items.map((it) => it.date).filter(Boolean).sort()[0] ?? "";
	f.updated = f.items.map((it) => it.updated).filter(Boolean).sort().at(-1) ?? "";
}

// The client script, named by its content so it can be cached for good.
const out = await Bun.build({ entrypoints: [join(root, "client/site.ts")], minify: true, target: "browser", format: "esm" });
if (!out.success) throw new AggregateError(out.logs, "client build failed");
const code = await out.outputs[0].text();
const hash = new Bun.CryptoHasher("sha256").update(code).digest("hex").slice(0, 10);
const jsDir = join(pub, "js");
if (existsSync(jsDir)) for (const f of readdirSync(jsDir)) if (/^site\.[0-9a-f]+\.js$/.test(f)) rmSync(join(jsDir, f));
await Bun.write(join(jsDir, `site.${hash}.js`), code);
const SCRIPT = `/js/site.${hash}.js`;
// Hovering a link starts loading the page behind it, so the click lands on a finished page.
// Never /review (behind a sign-in) or a link with a query, like ?raw.
const SPECULATION = `<script type="speculationrules">${JSON.stringify({
	prerender: [{ where: { and: [{ href_matches: "/*" }, { not: { href_matches: "/review*" } }, { not: { href_matches: "/*\\?*" } }] }, eagerness: "moderate" }],
})}</script>`;
writeFileSync(join(root, "src/site.gen.ts"), `// Written by \`bun run index\`: what every page links, so the Worker's pages match the built ones.
export const SCRIPT = ${JSON.stringify(SCRIPT)};
export const SPECULATION = ${JSON.stringify(SPECULATION)};
`);

// ---------- shared pieces ----------

const head = ({ title, about, extra = "" }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${esc(about)}">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
  <script type="module" src="${SCRIPT}"></script>
  ${SPECULATION}${extra}
</head>`;

const SEP = `<span class="sep">/</span>`;
const bar = (crumbs) => `<nav class="bar" aria-label="Breadcrumb"><span>${crumbs}</span><span class="links"><a href="https://x.com/zcknvsd" rel="me">X</a><a href="https://www.linkedin.com/in/zack-novosad/" rel="me">LinkedIn</a></span></nav>`;
const here = (text) => `<span class="here" aria-current="page">${esc(text)}</span>${SEP}`;
const up = (href, text) => `<a href="${href}">${esc(text)}</a>${SEP}`;

const statsPath = join(pub, "stats.json");
const stats = existsSync(statsPath) ? JSON.parse(readFileSync(statsPath, "utf8")) : null;
// Until the totals have been counted the header simply has no stats line.
const statsLine = stats
	? `<ul class="stats"><li><b>${n(stats.totals.commits)}</b> commits</li><li><b>${n(stats.pullRequests?.totals?.merged ?? 0)}</b> pull requests merged</li><li class="diff"><span class="add" title="lines added">+${n(stats.totals.additions)}</span> <span class="del" title="lines removed">−${n(stats.totals.deletions)}</span></li></ul>`
	: "";

const INTRO = `<header class="intro">
      <picture>
        <source type="image/avif" srcset="/img/zack-96.bd42986a.avif 1x, /img/zack-192.9435e298.avif 2x, /img/zack-288.eaf2fc93.avif 3x">
        <source type="image/webp" srcset="/img/zack-96.fde6322c.webp 1x, /img/zack-192.48be83d5.webp 2x, /img/zack-288.f6f633ef.webp 3x">
        <img class="avatar" src="/img/zack-96.a046fc36.jpg" srcset="/img/zack-192.f19555d6.jpg 2x, /img/zack-288.84454820.jpg 3x" width="72" height="72" alt="Black and white headshot of Zack Novosad" decoding="async" fetchpriority="high">
      </picture>
      <div class="who">
        <h1>Zack Novosad</h1>
        ${statsLine}
        <p class="building"><span>Building</span><a href="https://manyave.com"><span class="sw" aria-hidden="true"><i style="background:#6545a0"></i><i style="background:#272432"></i><i style="background:#f6f5f8"></i></span>ManyAve</a><a href="https://buildwithfriends.dev"><span class="sw" aria-hidden="true"><i style="background:oklch(0.549 0.228 294.32)"></i><i style="background:oklch(0.121 0.004 245.47)"></i><i style="background:oklch(0.97 0.003 264.54)"></i></span>BuildWithFriends</a></p>
      </div>
    </header>`;

const COLS = `<div class="cols" aria-hidden="true"><span>Name</span><span>Created</span><span>Updated</span><span>Visits</span></div>`;
const TW = `<svg class="tw" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 1.5 7 5 3.5 8.5"/></svg>`;

const short = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const date = (cls, d, label) => d
	? `<time class="n ${cls}" datetime="${d}"><span class="visually-hidden">${label} </span><span class="long">${d}</span><span class="short" aria-hidden="true">${short(d)}</span></time>`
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
	it.tags.length ? `<p class="tags">${it.tags.map((l) => `<a href="/labels/${esc(l)}/">${esc(l.split("/")[1])}</a>`).join("")}</p>` : ""
}</li>`;

const folderRow = (f) => `<details class="folder" open><summary class="dir">${TW}<span class="dname">${f.name}/</span>${cells(f, `${f.name}/`)}</summary><ul class="files">
          ${f.items.slice(0, NEWEST).map((it) => nameRow(it, f.name)).join("\n          ")}
          <li><a class="more" href="/${f.name}/">show more<span class="visually-hidden"> in ${f.name}/</span><span class="arr" aria-hidden="true">→</span></a></li>
        </ul></details>`;

const listPage = ({ title, about, crumbs, heading, lede, body }) => `${head({ title: `${title} · Zack Novosad`, about })}
<body>
  ${bar(crumbs)}
  <main>
    ${INTRO}
    <h2 class="ftitle">${heading}</h2>
    <p class="lede">${lede}</p>
    ${body}
  </main>
</body>
</html>
`;
const fileTable = (items) => `${COLS}
    <ul class="files flat">
      ${items.map(fileRow).join("\n      ")}
    </ul>`;

// ---------- homepage ----------

const OG = `
  <meta property="og:title" content="Zack Novosad">
  <meta property="og:url" content="https://zack.md/">
  <meta property="og:image" content="https://zack.md/img/zack-460.ddae0a5c.jpg">
  <meta property="og:image:width" content="460">
  <meta property="og:image:height" content="460">
  <meta property="og:image:alt" content="Black and white headshot of Zack Novosad">
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Zack Novosad","url":"https://zack.md","image":"https://zack.md/img/zack-460.ddae0a5c.jpg","sameAs":["https://x.com/zcknvsd","https://www.linkedin.com/in/zack-novosad/"]}</script>`;
writeFileSync(join(pub, "index.html"), `${head({ title: "Zack Novosad", about: "Zack Novosad's personal site.", extra: OG })}
<body>
  ${bar(here("zack.md"))}
  <main>
    ${INTRO}
    ${COLS}
    <div class="tree">
      ${folders.map(folderRow).join("\n      ")}
    </div>
  </main>
</body>
</html>
`);

// ---------- folders ----------

for (const f of folders) {
	writeFileSync(join(pub, f.name, "index.html"), listPage({
		title: `${f.name}/`, about: f.about, crumbs: `${up("/", "zack.md")}${here(f.name)}`,
		heading: `${f.name}/`, lede: esc(f.about), body: fileTable(f.items),
	}));
}

// ---------- backlinks and files.json ----------

// For each file, the other files whose text links to it. Links can be
// absolute (/agents/voice.md, https://zack.md/agents/voice.md) or relative.
const all = folders.flatMap((f) => f.items);
const byPath = new Map(all.map((it) => [it.path, it]));
for (const it of all) it.backlinks = [];
for (const from of all) {
	const text = readFileSync(join(pub, from.path), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
	const targets = new Set();
	for (const [, href] of text.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
		let url;
		try { url = new URL(href, `https://zack.md/${from.path}`); } catch { continue; }
		if (url.hostname !== "zack.md") continue;
		const to = decodeURIComponent(url.pathname).replace(/^\/+/, "");
		if (to !== from.path && byPath.has(to)) targets.add(to);
	}
	for (const to of targets) byPath.get(to).backlinks.push({ title: from.title, path: from.path });
}
for (const it of all) it.backlinks.sort((a, b) => a.title.localeCompare(b.title));

writeFileSync(join(pub, "files.json"), JSON.stringify(folders.map((f) => ({
	name: f.name, about: f.about,
	files: f.items.map(({ title, path, date, updated, labels, backlinks }) => ({ title, path, date, updated, labels, backlinks })),
})), null, 2) + "\n");

// ---------- labels ----------

// One page per label in use, one per facet, and one for all of them, so every
// label is a link. What a label means comes from its row in the taxonomy.
const meaning = (facet, value) =>
	taxonomy.split(`### ${facet}\n`)[1]?.split("\n###")[0].split("\n").find((row) => row.startsWith(`| \`${value}\` |`))?.split("|")[2].trim();
const SAYS = { type: (m) => `Every note that ${m}.`, topic: (m) => `Every note about ${m}.`, stage: (m) => `Every note for this stage: ${m}.`, source: (m) => `Every note made from ${m}.` };
const byLabel = new Map();
for (const it of all) for (const l of it.tags) byLabel.set(l, [...(byLabel.get(l) ?? []), it]);
const labelsDir = join(pub, "labels");
rmSync(labelsDir, { recursive: true, force: true });
const facets = new Map();
const ORDER = ["type", "topic", "stage", "source"];
const rank = (label) => ORDER.indexOf(label.split("/")[0]);
const LABELS = up("/", "zack.md");
for (const [label, items] of [...byLabel].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))) {
	const [facet, value] = label.split("/");
	facets.set(facet, [...(facets.get(facet) ?? []), value]);
	const m = meaning(facet, value);
	const about = m && SAYS[facet] ? SAYS[facet](m) : `Every note labeled ${label}.`;
	mkdirSync(join(labelsDir, facet, value), { recursive: true });
	writeFileSync(join(labelsDir, facet, value, "index.html"), listPage({
		title: `labels/${label}/`, about,
		crumbs: `${LABELS}${up("/labels/", "labels")}${up(`/labels/${facet}/`, facet)}${here(value)}`,
		heading: `${label}/`, lede: esc(about), body: fileTable(items.sort(newestFirst)),
	}));
}
const tagList = (facet, values) => `<p class="tags">${values.map((v) => `<a href="/labels/${facet}/${v}/">${v}</a>`).join("")}</p>`;
const TAXONOMY = `The full set is in the <a href="/agents/taxonomy.md">taxonomy</a>.`;
for (const [facet, values] of facets) {
	writeFileSync(join(labelsDir, facet, "index.html"), listPage({
		title: `labels/${facet}/`, about: `Every ${facet} label in use on zack.md.`,
		crumbs: `${LABELS}${up("/labels/", "labels")}${here(facet)}`,
		heading: `labels/${facet}/`, lede: `Every ${facet} label in use. ${TAXONOMY}`, body: tagList(facet, values),
	}));
}
if (facets.size) {
	writeFileSync(join(labelsDir, "index.html"), listPage({
		title: "labels/", about: "Every label in use on zack.md, grouped by kind.",
		crumbs: `${LABELS}${here("labels")}`,
		heading: "labels/", lede: `Every label in use, grouped by kind. ${TAXONOMY}`,
		body: [...facets].map(([facet, values]) => `<h3 class="facet"><a href="/labels/${facet}/">${facet}/</a></h3>\n    ${tagList(facet, values)}`).join("\n    "),
	}));
}
console.log(`Built the homepage, ${byLabel.size} label pages and ${folders.length} folders: ${folders.map((f) => `${f.name}/ (${f.items.length})`).join(", ")}; client ${SCRIPT}${stats ? "" : "; no stats.json yet, so no stats line"}`);
