export default {
  async fetch(): Promise<Response> {
    return new Response("# zack.md\n", { headers: { "content-type": "text/markdown; charset=utf-8" } });
  },
} satisfies ExportedHandler;
