// The only client script on the site:
//   - counts a visit when someone actually sees a note
//   - offers the site's files to the browser's AI agent through WebMCP
//   - sums up a note on hover with the browser's own on-device model, where there is one
//   - saves folder open/closed state in history and lets Esc go back from notes
//   - morphs note titles across page transitions and powers the /review swipe deck
export {}

const isNote = location.pathname.endsWith(".md")

// ---------- visits ----------

// A note counts once it's on screen. Pages loaded ahead of a click (the
// speculation rules prerender on hover) wait until they're shown, so a hover
// alone never counts. No cookies, no IDs: the count is the only thing kept.
const countVisit = () => navigator.sendBeacon("/visit", new Blob([location.pathname], { type: "text/plain" }))
if (isNote) {
  if ((document as Document & { prerendering?: boolean }).prerendering) {
    document.addEventListener("prerenderingchange", countVisit, { once: true })
  } else countVisit()
}

// ---------- WebMCP ----------

type Folder = { name: string; about: string; files: { title: string; path: string; date: string; updated: string; labels: string[] }[] }
type Tool = {
  name: string; description: string; inputSchema: object
  annotations?: Record<string, boolean>
  execute: (input: Record<string, unknown>) => Promise<unknown>
}

let manifest: Promise<Folder[]> | undefined
const files = () => (manifest ??= fetch("/files.json").then((r) => r.json() as Promise<Folder[]>))

const tools: Tool[] = [
  {
    name: "list_files",
    description:
      `Lists every folder on ${location.hostname} and the files in it, newest first: notes filed by subject, agent rules like the writing voice, and skills. Each file has a title, a path to pass to read_file, created and updated dates, and labels.`,
    inputSchema: { type: "object", properties: { folder: { type: "string", description: "Only this folder, like notes. Leave out for all." } } },
    annotations: { readOnlyHint: true },
    execute: async ({ folder }) => {
      const all = await files()
      return folder ? all.filter((f) => f.name === String(folder).replace(/\/$/, "")) : all
    },
  },
  {
    name: "read_file",
    description: `Returns a file from ${location.hostname} as raw Markdown, front matter included. Take the path from list_files.`,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Like notes/example.md" } },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: async ({ path }) => {
      const wanted = String(path).replace(/^\/+/, "")
      if (!(await files()).some((f) => f.files.some((file) => file.path === wanted))) {
        return { error: `No file at ${wanted}. Call list_files for the paths.` }
      }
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

type ModelContext = { registerTool: (tool: Tool) => unknown }
// Chrome's origin trial moved the API from navigator to document. Register on whichever this browser has.
const modelContext =
  (document as Document & { modelContext?: ModelContext }).modelContext ??
  (navigator as Navigator & { modelContext?: ModelContext }).modelContext
for (const tool of tools) {
  // Throws, or rejects, if the tool is already registered, as after a page comes back from the back/forward cache.
  try { Promise.resolve(modelContext?.registerTool(tool)).catch(() => {}) } catch {}
}

// ---------- history folder state & Esc back ----------

type NavEntry = { url?: string | null; index: number; getState: () => Record<string, unknown> | undefined }

if ("navigation" in window) {
  const nav = (window as Window & {
    navigation: {
      currentEntry: NavEntry | null; entries: () => NavEntry[]
      updateCurrentEntry: (opts: { state: unknown }) => void; back: () => unknown
    }
  }).navigation

  const folders = [...document.querySelectorAll<HTMLDetailsElement>("details.folder")]
    .map((el) => [el, el.querySelector(".dname")?.textContent?.trim() ?? ""] as const)
    .filter(([, name]) => name)

  if (folders.length) {
    const saved = nav.currentEntry?.getState()?.folders
    if (saved && typeof saved === "object") {
      const map = saved as Record<string, unknown>
      for (const [el, name] of folders) if (name in map) el.open = Boolean(map[name])
    }
    const save = () => {
      const state = nav.currentEntry?.getState()
      nav.updateCurrentEntry({
        state: { ...(state && typeof state === "object" ? state : {}), folders: Object.fromEntries(folders.map(([el, name]) => [name, el.open])) },
      })
    }
    for (const [el] of folders) el.addEventListener("toggle", save)
  }

  if (isNote) {
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const target = e.target as HTMLElement | null
      if (target && (target.matches("input, textarea, select") || target.isContentEditable)) return
      const current = nav.currentEntry
      if (!current || current.index <= 0) return
      const prev = nav.entries()[current.index - 1]
      if (prev?.url && new URL(prev.url).origin === location.origin) nav.back()
    })
  }
}

// ---------- cross-document title morphing ----------

type VTEvent = Event & {
  viewTransition: { finished: Promise<void> } | null
  activation?: { from?: { url?: string | null } | null; entry?: { url?: string | null } | null } | null
}

function morphTitle(rawUrl: string | null | undefined, vt: { finished: Promise<void> } | null, clearStale = false) {
  if (!vt || isNote) return
  if (clearStale) {
    for (const el of document.querySelectorAll<HTMLElement>('[style*="view-transition-name"]')) el.style.viewTransitionName = ""
  }
  if (!rawUrl) return
  const url = new URL(rawUrl, location.href)
  if (url.origin !== location.origin || !url.pathname.endsWith(".md")) return
  const el = document.querySelector<HTMLElement>(`a.file[href="${CSS.escape(url.pathname)}"] :is(.title, .name)`)
  if (!el) return
  el.style.viewTransitionName = "note-title"
  vt.finished.finally(() => { el.style.viewTransitionName = "" })
}

window.addEventListener("pageswap", (ev) => { const e = ev as VTEvent; morphTitle(e.activation?.entry?.url, e.viewTransition) })
window.addEventListener("pagereveal", (ev) => { const e = ev as VTEvent; morphTitle(e.activation?.from?.url, e.viewTransition, true) })

// ---------- /review swipe deck ----------

const deck = document.querySelector<HTMLElement>(".deck")
if (deck) {
  const countEl = document.querySelector<HTMLElement>("[data-pending-count]")
  const history: { card: HTMLElement; id: string }[] = []
  let busy = false

  const updateCount = () => {
    const n = deck.querySelectorAll<HTMLElement>(":scope > .card").length
    if (countEl) countEl.textContent = String(n)
    if (!n && !deck.querySelector(".muted")) {
      const p = document.createElement("p")
      p.className = "muted"
      p.textContent = "Nothing waiting."
      deck.replaceWith(p)
    }
  }

  const swipe = async (card: HTMLElement, action: "approve" | "reject") => {
    if (busy) return
    const id = card.dataset.id
    if (!id) return
    if (action === "approve" && card.dataset.blocked === "1") {
      card.style.removeProperty("--dx")
      card.classList.remove("shake")
      void card.offsetWidth
      card.classList.add("shake")
      return
    }
    busy = true
    card.style.removeProperty("--dx")
    card.classList.add(action === "approve" ? "swipe-right" : "swipe-left")
    const req = fetch(`/review/${id}/${action}`, { method: "POST", headers: { accept: "application/json" } })
    await new Promise((r) => setTimeout(r, 220))
    const res = await req.catch(() => null)
    if (!res?.ok) {
      card.classList.remove("swipe-right", "swipe-left")
      busy = false
      return
    }
    card.remove()
    card.classList.remove("swipe-right", "swipe-left")
    history.push({ card, id })
    updateCount()
    busy = false
  }

  const undoLast = async () => {
    if (busy || !history.length) return
    const last = history.pop()!
    busy = true
    const res = await fetch(`/review/${last.id}/undo`, { method: "POST", headers: { accept: "application/json" } }).catch(() => null)
    if (res?.ok) {
      if (!deck.isConnected) location.reload()
      else { deck.prepend(last.card); updateCount() }
    } else history.push(last)
    busy = false
  }

  let startX = 0, startY = 0, dx = 0, dragging = false, active: HTMLElement | null = null
  deck.addEventListener("pointerdown", (e) => {
    if (busy || e.button > 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest("button, a, input, summary")) return
    const top = deck.querySelector<HTMLElement>(":scope > .card")
    if (!top || !top.contains(target)) return
    active = top; startX = e.clientX; startY = e.clientY; dx = 0; dragging = false
    top.setPointerCapture(e.pointerId)
  })
  deck.addEventListener("pointermove", (e) => {
    if (!active) return
    const mx = e.clientX - startX, my = e.clientY - startY
    if (!dragging) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return
      if (Math.abs(my) > Math.abs(mx)) { active = null; return }
      dragging = true
      active.classList.add("dragging")
    }
    dx = mx
    active.style.setProperty("--dx", String(dx))
  })
  const endDrag = () => {
    if (!active) return
    const card = active; active = null
    card.classList.remove("dragging")
    if (dragging && Math.abs(dx) >= 90) void swipe(card, dx > 0 ? "approve" : "reject")
    else card.style.removeProperty("--dx")
    dragging = false; dx = 0
  }
  deck.addEventListener("pointerup", endDrag)
  deck.addEventListener("pointercancel", endDrag)

  deck.addEventListener("submit", (e) => {
    const form = e.target as HTMLFormElement | null
    const card = form?.closest<HTMLElement>(".card")
    const m = form?.getAttribute("action")?.match(/\/(approve|reject)$/)
    if (!card || !m) return
    e.preventDefault()
    void swipe(card, m[1] as "approve" | "reject")
  })

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
    const t = e.target as HTMLElement | null
    if (t && (t.matches("input, textarea, select") || t.isContentEditable)) return
    const top = deck.querySelector<HTMLElement>(":scope > .card")
    if ((e.key === "ArrowRight" || e.key === "d") && top) { e.preventDefault(); void swipe(top, "approve") }
    else if ((e.key === "ArrowLeft" || e.key === "a") && top) { e.preventDefault(); void swipe(top, "reject") }
    else if (e.key === "z" && !e.shiftKey) { e.preventDefault(); void undoLast() }
  })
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
