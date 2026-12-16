// \0virtual:cloudflare/worker-entry
var worker_entry_default = { async fetch() {
	return new Response("# zack.md\n", { headers: { "content-type": "text/markdown; charset=utf-8" } });
} };
export { worker_entry_default as default };
