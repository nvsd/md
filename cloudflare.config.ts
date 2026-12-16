import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "md",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/index.ts",
		domains: [
			"zack.md",
		],
	},
});
