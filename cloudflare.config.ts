import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "md",
		compatibilityDate: "2026-12-01",
		// ctx.exports reaches the Visits Durable Object without a binding.
		compatibilityFlags: ["enable_ctx_exports"],
		entrypoint: "./src/worker.ts",
		domains: [
			"zack.md",
		],
		assets: {
			// Notes are rendered, and pages get their visit counts. Pictures, fonts, the script, and the stylesheet skip the Worker.
			runWorkerFirst: ["/*", "!/img/*", "!/js/*", "!/css/*", "!/fonts/*", "!/curiosity/assets/*", "!/curiosity/media/*.webp", "!/style.css", "!/favicon.svg", "!/files.json", "!/stats.json"],
		},
		exports: {
			// Visit counts: one SQLite-backed Durable Object for the whole site.
			Visits: exports.durableObject({ storage: "sqlite" }),
			// Commit/PR ledger: append-only SQLite Durable Object with cursor state.
			Stats: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			ASSETS: bindings.assets(),
			WORK: bindings.kv(),
			MEDIA: bindings.r2({ name: "zack-md-media" }),
			WORKLOG_REPO: bindings.text("nvsd/worklog"),
			GITHUB_API: bindings.text("https://api.github.com"),
			ACCESS_TEAM_DOMAIN: bindings.secret(),
			ACCESS_AUD: bindings.secret(),
			GITHUB_TOKEN: bindings.secret(),
			STATS_INGEST_SECRET: bindings.secret(),
			GITHUB_WEBHOOK_SECRET: bindings.secret(),
		},
	},
});
