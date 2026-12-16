import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "md",
		compatibilityDate: "2026-12-01",
		domains: [
			"zack.md",
		],
	},
});
