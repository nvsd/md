// Builds the site's folder views from the files themselves:
//   - public/<folder>/index.html for every folder, listing everything in it
//   - the file tree on the homepage, 5 newest per folder, between the
//     <!-- folders --> markers in public/index.html
//   - public/files.json, the same listing for agents, with each file's
//     backlinks: the other files that link to it
//   - public/labels/<facet>/<value>/index.html for every label in use, so a
//     label on a note links to everything else that carries it
//   - public/js/site.<hash>.js from client/site.ts: ui-sdk's tree and the
//     WebMCP tools, linked from every page this script writes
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
const day = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d) : "");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Domain descriptions come from the taxonomy table, so folders and labels never drift apart.
const taxonomy = readFileSync(join(pub, "agents/taxonomy.md"), "utf8");
const domainSection = taxonomy.split("### domain")[1].split("###")[0];
const domains = [...domainSection.matchAll(/^\| `([a-z0-9-]+)` \| (.+) \|$/gm)].map(([, value, covers]) => ({ value, covers }));

const notesIn = (dir) =>
	readdirSync(join(pub, dir)).filter((f) => f.endsWith(".md")).map((f) => {
		const fm = frontMatter(readFileSync(join(pub, dir, f), "utf8"));
		return {
			title: fm.title ?? f,
			path: `${dir}/${f}`,
			date: iso(fm.date),
			labels: (fm.labels ?? []).filter((l) => !String(l).startsWith("domain/")).map((l) => String(l).split("/")[1]),
			// The same labels in full, facet/value, which is also their address under /labels/.
			tags: (fm.labels ?? []).map(String).filter((l) => !l.startsWith("domain/")),
		};
	});

const folders = [];
for (const { value, covers } of domains) {
	if (!existsSync(join(pub, value))) continue;
	const items = notesIn(value);
	if (items.length) folders.push({ name: value, about: `Notes on ${covers}.`, unit: ["note", "notes"], items });
}
folders.push({ name: "agents", about: "Rules for AI agents that write or work for Zack.", unit: ["file", "files"], items: notesIn("agents") });
folders.push({
	name: "skills",
	about: "Instructions an agent can load to do one job well.",
	unit: ["skill", "skills"],
	items: readdirSync(join(pub, "skills"))
		.filter((d) => statSync(join(pub, "skills", d)).isDirectory() && existsSync(join(pub, "skills", d, "SKILL.md")))
		.map((d) => {
			const fm = frontMatter(readFileSync(join(pub, "skills", d, "SKILL.md"), "utf8"));
			return { title: fm.name ?? d, path: `skills/${d}/SKILL.md`, date: iso(fm.metadata?.date), labels: [], tags: [] };
		}),
});
const newestFirst = (a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
for (const f of folders) f.items.sort(newestFirst);

const CHEVRON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
const FOLDER_ICON = `<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>`;
const FILE_ICON = `<svg class="icon file" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>`;

// The client script, named by its content so it can be cached for good.
const out = await Bun.build({ entrypoints: [join(root, "client/site.ts")], minify: true, target: "browser", format: "esm" });
if (!out.success) throw new AggregateError(out.logs, "client build failed");
const code = await out.outputs[0].text();
const hash = new Bun.CryptoHasher("sha256").update(code).digest("hex").slice(0, 10);
const jsDir = join(pub, "js");
if (existsSync(jsDir)) for (const f of readdirSync(jsDir)) if (/^site\.[0-9a-f]+\.js$/.test(f)) rmSync(join(jsDir, f));
await Bun.write(join(jsDir, `site.${hash}.js`), code);
const SCRIPT = `<script type="module" src="/js/site.${hash}.js"></script>`;

const fileItem = (it, chips = false) => `<ui-tree-item value="${esc(it.path)}" label="${esc(it.title)}">
            <ui-tree-item-label as-child><a href="/${esc(it.path)}">${FILE_ICON}<span class="body"><span class="title">${esc(it.title)}</span><span class="path">${esc(it.path)}</span></span>${it.date ? `<time datetime="${it.date}">${day(it.date)}</time>` : ""}</a></ui-tree-item-label>${
	// Label links sit beside the row's own link, never inside it.
	chips && it.tags.length ? `\n            <p class="chips">${it.tags.map((l) => `<a class="chip" href="/labels/${esc(l)}/">${esc(l.split("/")[1])}</a>`).join("")}</p>` : ""
}
          </ui-tree-item>`;

const branch = (f) => `<ui-tree-item value="${f.name}" label="${f.name}/">
        <ui-tree-item-label><ui-tree-item-indicator>${CHEVRON}</ui-tree-item-indicator>${FOLDER_ICON}<span class="body"><span class="folder-name">${f.name}/</span><span class="about">${esc(f.about)}</span></span><span class="count">${plural(f.items.length, ...f.unit)}</span></ui-tree-item-label>
        <ui-tree-group>
          ${f.items.slice(0, NEWEST).map((it) => fileItem(it)).join("\n          ")}
          <ui-tree-item value="${f.name}/" label="show more in ${f.name}/">
            <ui-tree-item-label as-child><a class="more" href="/${f.name}/">show more<span class="visually-hidden"> in ${f.name}/</span> <span aria-hidden="true">→</span></a></ui-tree-item-label>
          </ui-tree-item>
        </ui-tree-group>
      </ui-tree-item>`;

// Homepage tree and script.
const indexPath = join(pub, "index.html");
const index = readFileSync(indexPath, "utf8");
const tree = `<!-- folders -->
      <ui-tree aria-label="zack.md" mode="none" expand-on-press default-expanded="${folders.map((f) => f.name).join(",")}">
      ${folders.map(branch).join("\n      ")}
      </ui-tree>
      <!-- /folders -->`;
writeFileSync(indexPath, index
	.replace(/<!-- folders -->[\s\S]*?<!-- \/folders -->/, tree)
	.replace(/<!-- script -->[\s\S]*?<!-- \/script -->/, `<!-- script -->${SCRIPT}<!-- /script -->`));

// Backlinks: for each file, the other files whose text links to it. Links can be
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

// The same listing for agents.
writeFileSync(join(pub, "files.json"), JSON.stringify(folders.map((f) => ({
	name: f.name, about: f.about,
	files: f.items.map(({ title, path, date, labels, backlinks }) => ({ title, path, date, labels, backlinks })),
})), null, 2) + "\n");

const page = ({ title, about, crumb, heading, lede, body }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Zack Novosad</title>
  <meta name="description" content="${esc(about)}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
  ${SCRIPT}
</head>
<body>
  <main>
    <nav class="crumb mono"><a href="/">zack.md</a> / ${crumb}</nav>
    <h1 class="folder-title">${heading}</h1>
    <p class="lede">${lede}</p>
    ${body}
  </main>
</body>
</html>
`;
const fileTree = (name, items) => `<ui-tree aria-label="${name}" mode="none" class="flat">
          ${items.map((it) => fileItem(it, true)).join("\n          ")}
    </ui-tree>`;

// One page per folder, listing everything in it.
for (const f of folders) {
	writeFileSync(join(pub, f.name, "index.html"), page({
		title: `${f.name}/`, about: f.about, crumb: `${f.name} /`, heading: `${FOLDER_ICON}${f.name}/`,
		lede: `${esc(f.about)} ${plural(f.items.length, ...f.unit)}, newest first.`,
		body: fileTree(`${f.name}/`, f.items),
	}));
}

// One page per label in use, one per facet, and one for all of them, so every
// label is a link. What a label means comes from its row in the taxonomy.
const meaning = (facet, value) =>
	taxonomy.split(`### ${facet}\n`)[1]?.split("\n###")[0].split("\n").find((row) => row.startsWith(`| \`${value}\` |`))?.split("|")[2].trim();
const SAYS = { type: (m) => `Every note that ${m}.`, topic: (m) => `Every note about ${m}.`, stage: (m) => `Every note for this stage: ${m}.`, source: (m) => `Every note made from ${m}.` };
const byLabel = new Map();
for (const it of folders.flatMap((f) => f.items)) for (const l of it.tags) byLabel.set(l, [...(byLabel.get(l) ?? []), it]);
const labelsDir = join(pub, "labels");
rmSync(labelsDir, { recursive: true, force: true });
const facets = new Map();
const ORDER = ["type", "topic", "stage", "source"];
const rank = (label) => ORDER.indexOf(label.split("/")[0]);
for (const [label, items] of [...byLabel].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))) {
	const [facet, value] = label.split("/");
	facets.set(facet, [...(facets.get(facet) ?? []), value]);
	const m = meaning(facet, value);
	const about = m && SAYS[facet] ? SAYS[facet](m) : `Every note labeled ${label}.`;
	mkdirSync(join(labelsDir, facet, value), { recursive: true });
	writeFileSync(join(labelsDir, facet, value, "index.html"), page({
		title: `labels/${label}/`, about, crumb: `<a href="/labels/">labels</a> / <a href="/labels/${facet}/">${facet}</a> / ${value} /`, heading: `${label}/`,
		lede: `${esc(about)} ${plural(items.length, "note", "notes")}, newest first.`,
		body: fileTree(`${label}/`, items.sort(newestFirst)),
	}));
}
const chipList = (facet, values) => `<p class="chips">${values.map((v) => `<a class="chip" href="/labels/${facet}/${v}/">${v}</a>`).join("")}</p>`;
const TAXONOMY = `The full set is in the <a href="/agents/taxonomy.md">taxonomy</a>.`;
for (const [facet, values] of facets) {
	writeFileSync(join(labelsDir, facet, "index.html"), page({
		title: `labels/${facet}/`, about: `Every ${facet} label in use on zack.md.`, crumb: `<a href="/labels/">labels</a> / ${facet} /`, heading: `labels/${facet}/`,
		lede: `Every ${facet} label in use. ${TAXONOMY}`,
		body: chipList(facet, values),
	}));
}
if (facets.size) {
	writeFileSync(join(labelsDir, "index.html"), page({
		title: "labels/", about: "Every label in use on zack.md, grouped by kind.", crumb: "labels /", heading: "labels/",
		lede: `Every label in use, grouped by kind. ${TAXONOMY}`,
		body: [...facets].map(([facet, values]) => `<h2 class="mono"><a href="/labels/${facet}/">${facet}/</a></h2>\n    ${chipList(facet, values)}`).join("\n    "),
	}));
}
console.log(`Built ${byLabel.size} label pages and ${folders.length} folders: ${folders.map((f) => `${f.name}/ (${f.items.length})`).join(", ")}; client js/site.${hash}.js`);
