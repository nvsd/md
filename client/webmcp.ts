// WebMCP tool registration, lazy-loaded only when the browser exposes modelContext.
type Folder = { name: string; about: string; files: { title: string; path: string; date: string; updated: string; labels: string[] }[] }
type Tool = { name: string; description: string; inputSchema: object; annotations?: Record<string, boolean>; execute: (input: Record<string, unknown>) => Promise<unknown> }
export type ModelContext = { registerTool: (tool: Tool) => unknown }

export function initWebMcp(mc: ModelContext) {
  let manifest: Promise<Folder[]> | undefined
  const files = () => (manifest ??= fetch("/files.json").then((r) => r.json() as Promise<Folder[]>))
  const host = location.hostname
  const tools: Tool[] = [
    {
      name: "list_files",
      description: `Lists folders and files on ${host}, newest first, with titles, paths, dates, and labels.`,
      inputSchema: { type: "object", properties: { folder: { type: "string", description: "Optional folder name." } } },
      annotations: { readOnlyHint: true },
      execute: async ({ folder }) => {
        const all = await files()
        return folder ? all.filter((f) => f.name === String(folder).replace(/\/$/, "")) : all
      },
    },
    {
      name: "read_file",
      description: `Returns raw Markdown for a file on ${host}.`,
      inputSchema: { type: "object", properties: { path: { type: "string", description: "Path from list_files." } }, required: ["path"] },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: async ({ path }) => {
        const wanted = String(path).replace(/^\/+/, "")
        if (!(await files()).some((f) => f.files.some((x) => x.path === wanted))) return { error: `No file at ${wanted}.` }
        const res = await fetch(`/${wanted}?raw`)
        return res.ok ? await res.text() : { error: `Couldn't read ${wanted} (${res.status}).` }
      },
    },
    {
      name: "get_stats",
      description: "Returns lifetime GitHub totals: commits, lines, projects, and pull requests by year.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const res = await fetch("/stats.json")
        return res.ok ? await res.json() : { error: "Stats haven't been counted yet." }
      },
    },
    {
      name: "get_visits",
      description: `Returns live visit counts on ${host}, overall or filtered by file path or folder.`,
      inputSchema: { type: "object", properties: { path: { type: "string", description: "Optional file path or folder." } } },
      annotations: { readOnlyHint: true },
      execute: async ({ path }) => {
        const res = await fetch("/api/visits")
        if (!res.ok) return { error: "Visit counts unavailable." }
        const { total, counts } = (await res.json()) as { total: number; counts: Record<string, number> }
        const filter = typeof path === "string" ? path.trim().replace(/^\/+/, "") : ""
        if (!filter) return { total, counts }
        const prefix = filter.endsWith("/") ? filter : `${filter}/`
        const matched = Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith(prefix)))
        if (filter.endsWith("/") || Object.keys(matched).length) {
          return { folder: prefix, total: Object.values(matched).reduce((a, b) => a + b, 0), counts: matched }
        }
        return { path: filter, visits: counts[filter] ?? 0 }
      },
    },
  ]
  for (const t of tools) {
    try { Promise.resolve(mc.registerTool(t)).catch(() => {}) } catch {}
  }
}
