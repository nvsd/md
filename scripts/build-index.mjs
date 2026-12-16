// Builds the site's folder views from the files themselves:
//   - public/<folder>/index.html for every folder, listing everything in it
//   - the folder blocks on the homepage, 5 newest each, between the
//     <!-- folders --> markers in public/index.html
// Folders are each domain from the taxonomy that has notes, then agents/ and
// skills/. A file's address is its path under public/, nothing else.
// Usage: bun run index   (run after adding, moving or editing a file)
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
			return { title: fm.name ?? d, path: `skills/${d}/SKILL.md`, date: iso(fm.metadata?.date), labels: [] };
		}),
});
for (const f of folders) f.items.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));

const FOLDER_ICON = `<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>`;
const FILE_ICON = `<svg class="icon file" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>`;

const row = (it, chips = false) => `<li class="row">${FILE_ICON}<div class="body"><a href="/${esc(it.path)}">${esc(it.title)}</a><div class="path">${esc(it.path)}</div>${
	chips && it.labels.length ? `<div class="chips">${it.labels.map((l) => `<span class="chip">${esc(l)}</span>`).join("")}</div>` : ""
}</div>${it.date ? `<time datetime="${it.date}">${day(it.date)}</time>` : ""}</li>`;

const block = (f) => `<section class="folder">
        <div class="folder-head">${FOLDER_ICON}<a class="folder-name" href="/${f.name}/">${f.name}/</a><span class="count">${plural(f.items.length, ...f.unit)}</span></div>
        <p class="about">${esc(f.about)}</p>
        <ul class="rows">${f.items.slice(0, NEWEST).map((it) => row(it)).join("")}</ul>
        <a class="more" href="/${f.name}/">show more <span aria-hidden="true">→</span></a>
      </section>`;

// Homepage blocks. The pull request block is filled in by the Worker at request time.
const indexPath = join(pub, "index.html");
const index = readFileSync(indexPath, "utf8");
const blocks = `<!-- folders -->
      ${folders.map(block).join("\n      ")}
      <!-- prs --><!-- /prs -->
      <!-- /folders -->`;
writeFileSync(indexPath, index.replace(/<!-- folders -->[\s\S]*?<!-- \/folders -->/, blocks));

// One page per folder, listing everything in it.
for (const f of folders) {
	writeFileSync(join(pub, f.name, "index.html"), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${f.name}/ · Zack Novosad</title>
  <meta name="description" content="${esc(f.about)}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main>
    <nav class="crumb mono"><a href="/">zack.md</a> / ${f.name} /</nav>
    <h1 class="folder-title">${FOLDER_ICON}${f.name}/</h1>
    <p class="lede">${esc(f.about)} ${plural(f.items.length, ...f.unit)}, newest first.</p>
    <section class="folder">
      <ul class="rows">${f.items.map((it) => row(it, true)).join("")}</ul>
    </section>
  </main>
</body>
</html>
`);
}
console.log(`Built ${folders.length} folders: ${folders.map((f) => `${f.name}/ (${f.items.length})`).join(", ")}`);
