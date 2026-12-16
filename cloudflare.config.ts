import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "md",
		compatibilityDate: "2026-12-01",
		entrypoint: "./src/worker.ts",
		domains: [
			"zack.md",
		],
		assets: {
			runWorkerFirst: ["/", "/index.html", "/review", "/review/*", "/work", "/prs", "/prs/", "/*.md", "/*/*.md", "/*/*/*.md"],
		},
		env: {
			ASSETS: bindings.assets(),
			WORK: bindings.kv(),
			WORKLOG_REPO: bindings.text("nvsd/worklog"),
			GITHUB_API: bindings.text("https://api.github.com"),
			ACCESS_TEAM_DOMAIN: bindings.secret(),
			ACCESS_AUD: bindings.secret(),
			GITHUB_TOKEN: bindings.secret(),
		},
	},
});
