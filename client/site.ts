import "@ui-sdk/web/tree"
import { createAgent, registerTools } from "@ui-sdk/web/agent"

type File = { title: string; path: string; date: string; labels: string[] }
type Folder = { name: string; about: string; files: File[] }
type Tool = {
  name: string
  description: string
  inputSchema: object
  annotations?: Record<string, boolean>
  execute: (input: Record<string, unknown>) => Promise<unknown>
}
type ModelContext = { registerTool: (tool: Tool, options?: { signal?: AbortSignal }) => Promise<void> }

const modelContext = (document as Document & { modelContext?: ModelContext }).modelContext

// Everything here only reads, so the browser's agent needs no approval, except for anything marked for a person.
const agent = createAgent()
registerTools(agent, { allow: (step) => !step.confirm })

let manifest: Promise<Folder[]> | undefined
const files = () => (manifest ??= fetch("/files.json").then((res) => res.json() as Promise<Folder[]>))

const tools: Tool[] = [
  {
    name: "list_files",
    description:
      "Lists every folder on zack.md and the files in it, newest first: notes filed by subject, agent rules like the writing voice, and skills. Each file has a title, a path to pass to read_file, a date, and labels.",
    inputSchema: {
      type: "object",
      properties: { folder: { type: "string", description: "Only this folder, like startups. Leave out for all." } },
    },
    annotations: { readOnlyHint: true },
    execute: async ({ folder }) => {
      const all = await files()
      return folder ? all.filter((f) => f.name === String(folder).replace(/\/$/, "")) : all
    },
  },
  {
    name: "read_file",
    description: "Returns a file from zack.md as raw Markdown, front matter included. Take the path from list_files.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Like startups/posthog-first-1000-users.md" } },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: async ({ path }) => {
      const wanted = String(path).replace(/^\/+/, "")
      const known = (await files()).some((f) => f.files.some((file) => file.path === wanted))
      if (!known) return { error: `No file at ${wanted}. Call list_files for the paths.` }
      const res = await fetch(`/${wanted}?raw`)
      return res.ok ? await res.text() : { error: `Couldn't read ${wanted} (${res.status}).` }
    },
  },
  {
    name: "get_stats",
    description: "Returns lifetime GitHub totals: commits, lines added and removed, projects, and pull requests opened, merged, and reviewed, by year.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () => {
      const res = await fetch("/stats.json")
      return res.ok ? await res.json() : { error: "Stats haven't been counted yet." }
    },
  },
]

for (const tool of tools) modelContext?.registerTool(tool).catch(() => {})
