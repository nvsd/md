// Hover summary card with optional on-device Summarizer, lazy-loaded on first desktop hover.
type Summarizer = { summarizeStreaming: (input: string, opts?: { context?: string; signal?: AbortSignal }) => AsyncIterable<string> }
type SummarizerStatic = { availability: (opts: object) => Promise<string>; create: (opts: object) => Promise<Summarizer> }

export function initPeek(firstLink?: HTMLAnchorElement) {
  const d = document, w = window
  const opts = {
    type: "tldr", format: "plain-text", length: "short",
    sharedContext: "Notes from a personal site: breakdowns, product ideas, and agent rules.",
    expectedInputLanguages: ["en"], outputLanguage: "en",
  }
  const api = (globalThis as { Summarizer?: SummarizerStatic }).Summarizer
  const ready = api ? api.availability(opts).then((s) => (s === "available" ? api.create(opts) : undefined)).catch(() => undefined) : Promise.resolve(undefined)

  const card = d.createElement("div")
  card.className = "peek"; card.id = "peek"; card.popover = "manual"; card.setAttribute("role", "tooltip")
  const head = card.appendChild(d.createElement("p")); head.className = "peek-title"
  const text = card.appendChild(d.createElement("p")); text.className = "peek-text"
  d.body.append(card)

  const notes = new Map<string, Promise<{ title: string; about: string; body: string }>>()
  const summaries = new Map<string, string>()
  let cur: { link: HTMLAnchorElement; stop: AbortController } | undefined

  for (const a of d.querySelectorAll<HTMLAnchorElement>("a.file[title]")) a.removeAttribute("title")

  const hide = () => {
    cur?.stop.abort()
    cur?.link.style.removeProperty("anchor-name")
    cur?.link.removeAttribute("aria-describedby")
    cur = undefined
    if (card.matches(":popover-open")) card.hidePopover()
  }

  const parseNote = (raw: string) => {
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw)
    const get = (k: string) => m?.[1].match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^(["'])(.*)\1$/, "$2") ?? ""
    return { title: get("title"), about: get("description"), body: m ? raw.slice(m[0].length) : raw }
  }

  const load = (path: string) => {
    let p = notes.get(path)
    if (!p) {
      p = fetch(`${path}?raw`).then((r) => (r.ok ? r.text() : Promise.reject(r.status))).then(parseNote)
      p.catch(() => notes.delete(path))
      notes.set(path, p)
    }
    return p
  }

  const show = async (link: HTMLAnchorElement, stop: AbortController) => {
    const path = new URL(link.href).pathname
    const note = await load(path)
    if (stop.signal.aborted) return
    head.textContent = note.title || path.split("/").pop() || ""
    text.textContent = summaries.get(path) ?? note.about
    link.style.setProperty("anchor-name", "--peek")
    link.setAttribute("aria-describedby", "peek")
    card.showPopover()

    const model = await ready
    if (!model || summaries.has(path) || stop.signal.aborted) return
    let out = ""
    try {
      for await (const chunk of model.summarizeStreaming(note.body.slice(0, 12_000), { context: [note.title, note.about].filter(Boolean).join(". "), signal: stop.signal })) {
        text.textContent = out += chunk
      }
      if (out) summaries.set(path, out)
    } catch {
      if (!stop.signal.aborted) text.textContent = note.about
    }
  }

  const arm = (link: HTMLAnchorElement) => {
    if (link === cur?.link) return
    hide()
    const stop = new AbortController()
    cur = { link, stop }
    const timer = setTimeout(() => show(link, stop).catch(() => cur?.link === link && hide()), 500)
    stop.signal.addEventListener("abort", () => clearTimeout(timer))
  }

  d.addEventListener("pointerover", (e) => {
    const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a.file") : null
    if (link) arm(link)
  })
  d.addEventListener("pointerout", (e) => {
    const into = e.relatedTarget as Element | null
    if (cur && !(into && cur.link.contains(into))) hide()
  })
  w.addEventListener("pagehide", hide)
  w.addEventListener("keydown", (e) => e.key === "Escape" && hide())

  if (firstLink?.matches(":hover")) arm(firstLink)
}
