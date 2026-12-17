// The only script on zack.md. It does three things:
//   - counts a visit when someone actually sees a note
//   - offers the site's files to the browser's AI agent through WebMCP
//   - sums up a note on hover with the browser's own on-device model, where there is one
export {}

// ---------- visits ----------

// A note counts once it's on screen. Pages loaded ahead of a click (the
// speculation rules prerender on hover) wait until they're shown, so a hover
// alone never counts. No cookies, no IDs: the count is the only thing kept.
type PrerenderingDocument = Document & { prerendering?: boolean }

function countVisit() {
  navigator.sendBeacon("/visit", new Blob([location.pathname], { type: "text/plain" }))
}

if (location.pathname.endsWith(".md")) {
  if ((document as PrerenderingDocument).prerendering) {
    document.addEventListener("prerenderingchange", countVisit, { once: true })
  } else {
    countVisit()
  }
}

// ---------- WebMCP ----------

type File = { title: string; path: string; date: string; updated: string; labels: string[] }
type Folder = { name: string; about: string; files: File[] }
type Tool = {
  name: string
  description: string
  inputSchema: object
  annotations?: Record<string, boolean>
  execute: (input: Record<string, unknown>) => Promise<unknown>
}
type ModelContext = { registerTool: (tool: Tool) => unknown }

let manifest: Promise<Folder[]> | undefined
const files = () => (manifest ??= fetch("/files.json").then((res) => res.json() as Promise<Folder[]>))

const tools: Tool[] = [
  {
    name: "list_files",
    description:
      "Lists every folder on zack.md and the files in it, newest first: notes filed by subject, agent rules like the writing voice, and skills. Each file has a title, a path to pass to read_file, created and updated dates, and labels.",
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

// Chrome's origin trial moved the API from navigator to document. Register on whichever this browser has.
const modelContext =
  (document as Document & { modelContext?: ModelContext }).modelContext ??
  (navigator as Navigator & { modelContext?: ModelContext }).modelContext
for (const tool of tools) {
  // Throws, or rejects, if the tool is already registered, as after a page comes back from the back/forward cache.
  try {
    Promise.resolve(modelContext?.registerTool(tool)).catch(() => {})
  } catch {}
}

// ---------- summary on hover ----------

// Hover a file row and, after a beat, a card with the note's title and what
// it's about appears under it. Where the browser has its own language model
// downloaded, that model writes a one-line summary of the note on this
// machine, so nothing is sent anywhere. Everywhere else the card shows the
// note's own description. A hover never starts the model's download, which is
// several gigabytes. Phones and other touch screens keep the plain rows.
type Summarizer = {
  summarizeStreaming: (input: string, options?: { context?: string; signal?: AbortSignal }) => AsyncIterable<string>
}
type SummarizerOptions = {
  type: "tldr"
  format: "plain-text"
  length: "short"
  sharedContext: string
  expectedInputLanguages: string[]
  outputLanguage: string
}
type SummarizerStatic = {
  availability: (options: SummarizerOptions) => Promise<"unavailable" | "downloadable" | "downloading" | "available">
  create: (options: SummarizerOptions) => Promise<Summarizer>
}

const SUMMARY: SummarizerOptions = {
  type: "tldr",
  format: "plain-text",
  length: "short",
  sharedContext: "Notes from a personal website: step-by-step breakdowns, product ideas, and rules for AI agents.",
  expectedInputLanguages: ["en"],
  outputLanguage: "en",
}
const DWELL = 500 // ms on a row before it counts as interest, the same delay browsers use for hover cards
const MAX_INPUT = 12_000 // characters of the note to read; the start says what a note is about

// The card hangs off its row with anchor positioning. A browser without it would put the card in the middle of the page.
const canPeek =
  matchMedia("(hover: hover) and (pointer: fine)").matches &&
  CSS.supports("position-area", "bottom") &&
  document.querySelector("a.file") !== null

if (canPeek) peek(summarizer())

// The on-device summarizer, if this browser has one ready. Resolves to undefined otherwise.
async function summarizer() {
  const api = (globalThis as { Summarizer?: SummarizerStatic }).Summarizer
  try {
    return api && (await api.availability(SUMMARY)) === "available" ? await api.create(SUMMARY) : undefined
  } catch {
    return undefined
  }
}

// Splits a note into its front matter's title and description, and its body.
function parseNote(raw: string) {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(raw)
  const field = (name: string) => match?.[1].match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^(["'])(.*)\1$/, "$2") ?? ""
  return { title: field("title"), about: field("description"), body: match ? raw.slice(match[0].length) : raw }
}

function peek(ready: Promise<Summarizer | undefined>) {
  const card = document.createElement("div")
  card.className = "peek"
  card.id = "peek"
  card.popover = "manual"
  card.setAttribute("role", "tooltip")
  const head = card.appendChild(document.createElement("p"))
  head.className = "peek-title"
  const text = card.appendChild(document.createElement("p"))
  text.className = "peek-text"
  document.body.append(card)

  const notes = new Map<string, Promise<{ title: string; about: string; body: string }>>()
  const summaries = new Map<string, string>()
  let current: { link: HTMLAnchorElement; stop: AbortController } | undefined

  // The rows' title attribute would put the browser's own tooltip on top of the card, and the card shows the title anyway.
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a.file[title]")) link.removeAttribute("title")

  const hide = () => {
    current?.stop.abort()
    current?.link.style.removeProperty("anchor-name")
    current?.link.removeAttribute("aria-describedby")
    current = undefined
    if (card.matches(":popover-open")) card.hidePopover()
  }

  const load = (path: string) => {
    let note = notes.get(path)
    if (!note) {
      note = fetch(`${path}?raw`).then((res) => (res.ok ? res.text() : Promise.reject(res.status))).then(parseNote)
      note.catch(() => notes.delete(path))
      notes.set(path, note)
    }
    return note
  }

  const show = async (link: HTMLAnchorElement, stop: AbortController) => {
    const path = new URL(link.href).pathname
    const note = await load(path)
    if (stop.signal.aborted) return
    head.textContent = note.title || path.split("/").pop() || ""
    text.textContent = summaries.get(path) ?? note.about
    link.style.setProperty("anchor-name", "--peek")
    link.setAttribute("aria-describedby", card.id)
    card.showPopover()

    const model = await ready
    if (!model || summaries.has(path) || stop.signal.aborted) return
    let summary = ""
    const context = [note.title, note.about].filter(Boolean).join(". ")
    try {
      for await (const chunk of model.summarizeStreaming(note.body.slice(0, MAX_INPUT), { context, signal: stop.signal })) {
        summary += chunk
        text.textContent = summary
      }
      if (summary) summaries.set(path, summary)
    } catch {
      // The model gave up or the pointer left. The note's own description is the next best thing.
      if (!stop.signal.aborted) text.textContent = note.about
    }
  }

  document.addEventListener("pointerover", (event) => {
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a.file") : null
    if (!link || link === current?.link) return
    hide()
    const stop = new AbortController()
    current = { link, stop }
    const timer = setTimeout(() => show(link, stop).catch(() => current?.link === link && hide()), DWELL)
    stop.signal.addEventListener("abort", () => clearTimeout(timer))
  })
  document.addEventListener("pointerout", (event) => {
    const into = event.relatedTarget as Element | null
    if (current && !(into && current.link.contains(into))) hide()
  })
  // Leaving the page (a click, or Back) shouldn't bring a stale card back with it.
  addEventListener("pagehide", hide)
  addEventListener("keydown", (event) => event.key === "Escape" && hide())
}
