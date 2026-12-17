// Records a snapshot of repo, website, and MCP/agent metadata to meta.jsonl.
// Usage:
//   bun run meta              append current working tree snapshot (skips if unchanged)
//   bun run meta --ref HEAD   append snapshot from a git ref (e.g. baseline)
//   bun run meta --print      print current snapshot without writing
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const logPath = join(root, "meta.jsonl");
const args = process.argv.slice(2);
const refIdx = args.indexOf("--ref");
const ref = refIdx >= 0 ? args[refIdx + 1] : null;
const printOnly = args.includes("--print");

function listWorktree(dir = root, prefix = "") {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git" || entry.name === "node_modules") continue;
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...listWorktree(join(dir, entry.name), rel));
		else out.push(rel);
	}
	return out.sort();
}

function listRef(gitRef) {
	return execFileSync("git", ["ls-tree", "-r", "--name-only", gitRef], { cwd: root, encoding: "utf8" })
		.split("\n")
		.filter(Boolean)
		.sort();
}

function readTarget(path) {
	if (ref) {
		try {
			return execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			return null;
		}
	}
	const full = join(root, path);
	return existsSync(full) ? readFileSync(full, "utf8") : null;
}

const isSource = (p) =>
	(p.startsWith("src/") || p.startsWith("client/") || p.startsWith("scripts/") || p.startsWith("aggregator/")) &&
	(p.endsWith(".ts") || p.endsWith(".mjs")) ||
	p === "public/style.css" || p === "public/_headers" || p === "public/favicon.svg";

const lineCount = (txt) => (txt ? txt.split("\n").length - (txt.endsWith("\n") ? 1 : 0) : 0);
const byteCount = (txt) => Buffer.byteLength(txt ?? "", "utf8");

function collect() {
	const files = ref ? listRef(ref) : listWorktree();
	const fileSet = new Set(files);

	// 1. Repo metadata
	let sourceFiles = 0;
	let sourceLines = 0;
	let sourceBytes = 0;
	const byArea = {};
	for (const p of files) {
		if (!isSource(p)) continue;
		const txt = readTarget(p);
		if (txt === null) continue;
		const lines = lineCount(txt);
		const bytes = byteCount(txt);
		const area = p.split("/")[0];
		sourceFiles++;
		sourceLines += lines;
		sourceBytes += bytes;
		byArea[area] ??= { files: 0, lines: 0, bytes: 0 };
		byArea[area].files++;
		byArea[area].lines += lines;
		byArea[area].bytes += bytes;
	}
	const pkg = JSON.parse(readTarget("package.json") ?? "{}");
	const runtimeDeps = Object.keys(pkg.dependencies ?? {}).sort();

	// 2. Website metadata
	const htmlPages = files.filter((p) => p.startsWith("public/") && p.endsWith(".html")).length;
	const mdFiles = files.filter((p) => p.startsWith("public/") && p.endsWith(".md")).length;
	const siteGen = readTarget("src/site.gen.ts") ?? "";
	const genScript = siteGen.match(/export const SCRIPT = "([^"]+)"/)?.[1];
	const genStyle = siteGen.match(/export const STYLE = "([^"]+)"/)?.[1];
	const jsFile = (genScript ? `public${genScript}` : null) ?? files.find((p) => /^public\/js\/site\.[0-9a-zA-Z_-]+\.js$/.test(p)) ?? null;
	const jsTxt = jsFile ? readTarget(jsFile) ?? "" : "";
	const cssFile = (genStyle ? `public${genStyle}` : null) ?? files.find((p) => /^public\/css\/style\.[0-9a-zA-Z_-]+\.css$/.test(p)) ?? null;
	const cssBundleTxt = cssFile ? readTarget(cssFile) ?? "" : "";
	const cssTxt = readTarget("public/style.css") ?? "";
	const rootBlock = cssTxt.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
	const designTokens = (rootBlock.match(/--[a-z0-9-]+\s*:/g) ?? []).length;
	const discoveryFiles = [
		"public/files.json",
		"public/llms.txt",
		"public/robots.txt",
		"public/sitemap.xml",
		"public/feed.xml",
		"public/feed.json",
		"public/search.json",
	].filter((p) => fileSet.has(p)).map((p) => p.slice("public/".length));
	const wellKnown = files.filter((p) => p.startsWith("public/.well-known/")).map((p) => p.slice("public/".length));

	// 3. MCP & Agent metadata
	const clientTxt = files
		.filter((p) => p.startsWith("client/") && p.endsWith(".ts"))
		.map((p) => readTarget(p) ?? "")
		.join("\n");
	const webMcpTools = [...clientTxt.matchAll(/name:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
	const sharedOrBuild = (readTarget("src/shared.ts") ?? "") + (readTarget("scripts/build-index.mjs") ?? "");
	const declarativeTools = [...new Set([...sharedOrBuild.matchAll(/toolname="([a-z0-9_]+)"/g)].map((m) => m[1]))];
	const mcpTxt = readTarget("src/mcp.ts") ?? "";
	const remoteTools = [...mcpTxt.matchAll(/tool\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
	const remotePrompts = [...mcpTxt.matchAll(/name:\s*"([a-z0-9-]+)"/g)]
		.map((m) => m[1])
		.filter((n) => !n.includes("."));
	const filesJson = JSON.parse(readTarget("public/files.json") ?? "[]");
	const remoteResources = mcpTxt ? filesJson.reduce((sum, f) => sum + (f.files?.length ?? 0), 0) : 0;

	let commit = "working-tree";
	try {
		commit = execFileSync("git", ["rev-parse", "--short", ref ?? "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		if (!ref) {
			const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim();
			if (dirty) commit += "-dirty";
		}
	} catch {}

	return {
		at: new Date().toISOString(),
		commit,
		repo: {
			totalFiles: files.length,
			sourceFiles,
			sourceLines,
			sourceBytes,
			byArea,
			runtimeDeps,
		},
		website: {
			htmlPages,
			mdFiles,
			clientJsBytes: byteCount(jsTxt),
			cssBundleBytes: byteCount(cssBundleTxt || cssTxt),
			cssBytes: byteCount(cssTxt),
			cssLines: lineCount(cssTxt),
			designTokens,
			discoveryFiles,
			wellKnown,
		},
		mcp: {
			webMcpTools,
			declarativeTools,
			remoteEndpoint: Boolean(mcpTxt),
			remoteTools,
			remoteResources,
			remotePrompts,
		},
	};
}

const snap = collect();
if (printOnly) {
	console.log(JSON.stringify(snap, null, 2));
	process.exit(0);
}

const existing = existsSync(logPath)
	? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
	: [];
const prev = existing.at(-1);
const fingerprint = (s) => JSON.stringify({ repo: s.repo, website: s.website, mcp: s.mcp });

if (prev && fingerprint(prev) === fingerprint(snap)) {
	console.log(`No metadata changes since ${prev.commit} (${prev.at.slice(0, 10)}).`);
	process.exit(0);
}

existing.push(snap);
writeFileSync(logPath, existing.map((s) => JSON.stringify(s)).join("\n") + "\n");

const delta = (a, b) => (b === a ? "0" : `${b > a ? "+" : ""}${b - a}`);
console.log(
	`Recorded ${snap.commit}: ${snap.repo.sourceLines} source lines` +
	(prev ? ` (${delta(prev.repo.sourceLines, snap.repo.sourceLines)})` : "") +
	`, client ${snap.website.clientJsBytes}B, CSS ${snap.website.cssBytes}B (${snap.website.designTokens} tokens), ` +
	`${snap.mcp.webMcpTools.length + snap.mcp.declarativeTools.length} WebMCP + ${snap.mcp.remoteTools.length} remote MCP tools.`
);
