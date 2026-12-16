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
			runWorkerFirst: ["/login", "/logout", "/review", "/review/*", "/work"],
		},
		env: {
			WORK: bindings.kv(),
			WORKLOG_REPO: bindings.text("nvsd/worklog"),
			GITHUB_API: bindings.text("https://api.github.com"),
			ADMIN_PASSWORD: bindings.secret(),
			SESSION_SECRET: bindings.secret(),
			GITHUB_TOKEN: bindings.secret(),
		},
	},
});
