// Filters out lockfiles, vendored dependencies, build output, and generated
// files so line counts reflect real code rather than automated churn.

const LOCKFILE_NAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "go.sum",
  "podfile.lock",
  "package.resolved",
  "flake.lock",
  "mix.lock",
  "pubspec.lock",
  "gradle.lockfile",
  "packages.lock.json",
]);

const NOISE_DIRS = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".vercel",
  ".wrangler",
  ".cloudflare",
  "__pycache__",
  "Pods",
  "coverage",
]);

const NOISE_SUFFIXES = [
  ".lock",
  ".min.js",
  ".min.mjs",
  ".min.cjs",
  ".min.css",
  ".js.map",
  ".css.map",
  ".snap",
  ".pb.go",
  ".pb.ts",
  ".pb.js",
  "_pb2.py",
  ".g.dart",
  ".freezed.dart",
  ".svg",
  ".csv",
  ".tsv",
  ".parquet",
  ".wasm",
  ".ico",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
  ".gif",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
];

const GENERATED_PATTERN = /(^|[./_-])(generated|gen|autogen)\.[^/]+$/i;
const DATA_JSON_MAX_LINES = 2_000;

export function isNoiseFile(rawPath: string): boolean {
  const path = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!path) return true;
  const parts = path.split("/");
  const base = parts[parts.length - 1]!.toLowerCase();

  if (LOCKFILE_NAMES.has(base)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (NOISE_DIRS.has(parts[i]!)) return true;
  }
  for (const suffix of NOISE_SUFFIXES) {
    if (base.endsWith(suffix)) return true;
  }
  if (GENERATED_PATTERN.test(base)) return true;
  return false;
}

export interface FileDiff {
  path: string;
  additions: number;
  deletions: number;
}

export function sumFilteredFiles(files: readonly FileDiff[]): {
  additions: number;
  deletions: number;
  skippedFiles: number;
} {
  let additions = 0;
  let deletions = 0;
  let skippedFiles = 0;

  for (const file of files) {
    const a = Number(file.additions) || 0;
    const d = Number(file.deletions) || 0;
    if (isNoiseFile(file.path)) {
      skippedFiles++;
      continue;
    }
    // Large JSON/YAML files are almost always data fixtures, OpenAPI specs, or exports.
    const lower = file.path.toLowerCase();
    if ((lower.endsWith(".json") || lower.endsWith(".jsonc") || lower.endsWith(".yaml") || lower.endsWith(".yml")) && a + d > DATA_JSON_MAX_LINES) {
      skippedFiles++;
      continue;
    }
    additions += a;
    deletions += d;
  }

  return { additions, deletions, skippedFiles };
}
