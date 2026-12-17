// Checks every note against public/agents/taxonomy.md. A note lives in the
// folder named for its domain label: public/<domain>/<slug>.md.
// Usage: bun run check   (exits non-zero on any problem)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { splitFrontMatter } from "../src/shared.ts";

const root = new URL("..", import.meta.url).pathname;
const taxonomyPath = join(root, "public/agents/taxonomy.md");

if (!existsSync(taxonomyPath)) {
	console.log("No taxonomy.md found; skipping taxonomy check.");
	process.exit(0);
}

const { meta: siteMeta } = splitFrontMatter(readFileSync(join(root, "site.md"), "utf8"));
const siteHost = String(siteMeta.host ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
if (!siteHost) throw new Error("site.md must define host");
const siteOrigin = `https://${siteHost}`;

function frontMatter(text, file) {
	const { meta } = splitFrontMatter(text);
	if (!Object.keys(meta).length) throw new Error(`${file}: no front matter`);
	return meta;
}

// Facet values come from the tables under "### <facet>"; counts from the Rules table.
function loadTaxonomy() {
	const text = readFileSync(taxonomyPath, "utf8");
	const version = frontMatter(text, "taxonomy.md").taxonomy_version;
	const values = {};
	let facet = null;
	for (const line of text.split("\n")) {
		const h = line.match(/^### (\S+)$/);
		if (h) { facet = h[1]; values[facet] = []; continue; }
		if (line.startsWith("## ")) facet = null;
		const row = facet && line.match(/^\| `([a-z0-9-]+)` \|/);
		if (row) values[facet].push(row[1]);
	}
	const counts = {};
	for (const [, f, rule] of text.matchAll(/^\| `([a-z]+)` \| (exactly \d+|\d+ to \d+) \|$/gm)) {
		const n = rule.match(/\d+/g).map(Number);
		counts[f] = { min: n[0], max: n[n.length - 1] };
	}
	return { version, values, counts, order: Object.keys(counts) };
}

const REQUIRED = ["title", "description", "slug", "date", "updated", "author", "source", "labels", "taxonomy_version", "humanizer", "language", "status", "canonical"];
const REQUIRED_SOURCE = ["title", "url", "author", "publisher", "published", "accessed"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const tax = loadTaxonomy();
const problems = [];
const files = tax.values.domain.flatMap((d) => {
	try { return readdirSync(join(root, "public", d)).filter((f) => f.endsWith(".md") && f !== "index.md").map((f) => `${d}/${f}`); }
	catch { return []; }
});

for (const file of files) {
	const err = (msg) => problems.push(`${file}: ${msg}`);
	let fm;
	try { fm = frontMatter(readFileSync(join(root, "public", file), "utf8"), file); }
	catch (e) { err(e.message); continue; }

	for (const k of REQUIRED) if (fm[k] == null || fm[k] === "") err(`missing ${k}`);
	for (const k of REQUIRED_SOURCE) if (!fm.source?.[k]) err(`missing source.${k}`);
	for (const k of ["date", "updated"]) if (fm[k] && !DATE.test(String(fm[k]))) err(`${k} must be YYYY-MM-DD`);
	for (const k of ["published", "accessed"]) if (fm.source?.[k] && !DATE.test(String(fm.source[k]))) err(`source.${k} must be YYYY-MM-DD`);
	const domain = (fm.labels ?? []).find((l) => String(l).startsWith("domain/"))?.slice(7);
	const want = `${domain}/${fm.slug}.md`;
	if (fm.slug && domain && file !== want) err(`must be at public/${want}, the folder for its domain`);
	if (fm.slug && domain && fm.canonical !== `${siteOrigin}/${want}`) err(`canonical must be ${siteOrigin}/${want}`);
	if (fm.taxonomy_version !== tax.version) err(`taxonomy_version is ${fm.taxonomy_version}, taxonomy is v${tax.version}`);
	if (!["draft", "published"].includes(fm.status)) err(`status must be draft or published`);

	const labels = Array.isArray(fm.labels) ? fm.labels : [];
	const seen = {};
	for (const label of labels) {
		const [facet, value, extra] = String(label).split("/");
		if (extra !== undefined || !tax.values[facet]) { err(`bad label "${label}"`); continue; }
		if (!tax.values[facet].includes(value)) { err(`"${value}" is not an allowed ${facet}`); continue; }
		(seen[facet] ??= []).push(value);
	}
	for (const [facet, { min, max }] of Object.entries(tax.counts)) {
		const n = seen[facet]?.length ?? 0;
		if (n < min || n > max) err(`${facet}: has ${n}, needs ${min === max ? min : `${min} to ${max}`}`);
	}
	const expected = tax.order.flatMap((f) => (seen[f] ?? []).slice().sort().map((v) => `${f}/${v}`));
	if (labels.join() !== expected.join() && !problems.some((p) => p.startsWith(file))) err(`labels out of order, expected: ${expected.join(", ")}`);
}

if (problems.length) {
	console.error(problems.join("\n"));
	process.exit(1);
}
console.log(`${files.length} note(s) OK against taxonomy v${tax.version}`);
