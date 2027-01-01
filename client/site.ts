// Core site entry script: tiny initial payload; heavy optional features lazy-load only when needed.
import type { ModelContext } from "./webmcp"

const d = document, l = location, w = window
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = d) => r.querySelector<T>(s)
const isNote = l.pathname.endsWith(".md")

// ---------- visits ----------

const countVisit = () => {
  const path = l.pathname
  if (!navigator.sendBeacon?.("/visit", new Blob([path], { type: "text/plain" }))) {
    fetch("/visit", { method: "POST", body: path, keepalive: true }).catch(() => {})
  }
}
if (isNote) {
  if ((d as Document & { prerendering?: boolean }).prerendering) {
    d.addEventListener("prerenderingchange", countVisit, { once: true })
  } else countVisit()
}

const visitCells = d.querySelectorAll<HTMLElement>("[data-visits]")
if (visitCells.length) {
  w.addEventListener("pageshow", (e) => {
    if (!e.persisted) return
    fetch("/api/visits").then((r) => (r.ok ? r.json() : null)).then((data: { counts?: Record<string, number> } | null) => {
      const counts = data?.counts
      if (!counts) return
      for (const el of visitCells) {
        const key = el.dataset.visits ?? ""
        const n = key.endsWith("/")
          ? Object.entries(counts).reduce((s, [p, v]) => (p.startsWith(key) ? s + v : s), 0)
          : counts[key] ?? 0
        el.textContent = n.toLocaleString("en-US")
      }
    }).catch(() => {})
  })
}

// ---------- films ----------

if (w.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  for (const film of d.querySelectorAll<HTMLVideoElement>("video[autoplay]")) {
    film.autoplay = false
    film.pause()
  }
} else {
  for (const more of d.querySelectorAll<HTMLDetailsElement>("details.looks")) {
    more.addEventListener("toggle", () => {
      // A browser that won't play it leaves the controls to press.
      for (const film of more.querySelectorAll("video")) film.play().catch(() => {})
    }, { once: true })
  }
}

// ---------- history folder state & Esc back ----------

type NavEntry = { url?: string | null; index: number; getState: () => Record<string, unknown> | undefined }
type NavAPI = { currentEntry: NavEntry | null; entries: () => NavEntry[]; updateCurrentEntry: (o: { state: unknown }) => void; back: () => unknown }

if ("navigation" in w) {
  const nav = (w as Window & { navigation: NavAPI }).navigation
  const folders = [...d.querySelectorAll<HTMLDetailsElement>("details.folder")]
    .map((el) => [el, $(".dname", el)?.textContent?.trim() ?? ""] as const)
    .filter(([, name]) => name)

  if (folders.length) {
    const saved = nav.currentEntry?.getState()?.folders as Record<string, unknown> | undefined
    if (saved && typeof saved === "object") {
      for (const [el, name] of folders) if (name in saved) el.open = Boolean(saved[name])
    }
    const save = () => {
      const cur = nav.currentEntry?.getState()
      nav.updateCurrentEntry({
        state: { ...(cur && typeof cur === "object" ? cur : {}), folders: Object.fromEntries(folders.map(([el, name]) => [name, el.open])) },
      })
    }
    for (const [el] of folders) el.addEventListener("toggle", save)
  }

  if (isNote) {
    d.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.matches("input,textarea,select") || t.isContentEditable)) return
      const cur = nav.currentEntry
      const prev = cur && cur.index > 0 ? nav.entries()[cur.index - 1] : null
      if (prev?.url && new URL(prev.url).origin === l.origin) nav.back()
    })
  }
}

// ---------- cross-document title morphing ----------

type VTEvent = Event & { viewTransition: { finished: Promise<void> } | null; activation?: { from?: { url?: string | null } | null; entry?: { url?: string | null } | null } | null }

function morphTitle(rawUrl: string | null | undefined, vt: { finished: Promise<void> } | null, clear = false) {
  if (!vt || isNote) return
  if (clear) for (const el of d.querySelectorAll<HTMLElement>('[style*="view-transition-name"]')) el.style.viewTransitionName = ""
  if (!rawUrl) return
  const u = new URL(rawUrl, l.href)
  if (u.origin !== l.origin || !u.pathname.endsWith(".md")) return
  const el = $<HTMLElement>(`a.file[href="${CSS.escape(u.pathname)}"] :is(.title,.name)`)
  if (!el) return
  el.style.viewTransitionName = "note-title"
  vt.finished.finally(() => { el.style.viewTransitionName = "" })
}

w.addEventListener("pageswap", (ev) => { const e = ev as VTEvent; morphTitle(e.activation?.entry?.url, e.viewTransition) })
w.addEventListener("pagereveal", (ev) => { const e = ev as VTEvent; morphTitle(e.activation?.from?.url, e.viewTransition, true) })

// ---------- lazy-loaded features ----------

declare const __WEBMCP__: string, __REVIEW__: string, __PEEK__: string, __SEARCH__: string, __TIMELINE__: string

const mc = (d as Document & { modelContext?: ModelContext }).modelContext ?? (navigator as Navigator & { modelContext?: ModelContext }).modelContext
if (mc) void import(__WEBMCP__).then((m) => m.initWebMcp(mc))

const timeline = $<HTMLElement>("main.tl")
if (timeline) void import(__TIMELINE__).then((m) => m.initTimeline(timeline))

// Files and search open in a dialog on the homepage. Links to it from other pages end in #files.
const files = $<HTMLDialogElement>("dialog#files")
const openFiles = () => {
  if (!files || files.open) return
  files.showModal()
  // Don't raise a phone's keyboard before anyone asked to type.
  if (matchMedia("(pointer:coarse)").matches) (d.activeElement as HTMLElement | null)?.blur()
}
if (files) {
  d.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null
    if (!t) return
    if (t.closest("a[data-files]")) { e.preventDefault(); openFiles() }
    else if (t === files || t.closest("[data-close]")) files.close()
  })
  const fromHash = () => {
    if (l.hash !== "#files") return
    history.replaceState(history.state, "", l.pathname + l.search)
    openFiles()
  }
  w.addEventListener("hashchange", fromHash)
  fromHash()
}

const deck = $<HTMLElement>(".deck")
if (deck) void import(__REVIEW__).then((m) => m.initReview(deck))

const sForm = $<HTMLFormElement>("form.search")
const sInput = sForm ? $<HTMLInputElement>('input[type="search"]', sForm) : null
if (sForm && sInput) {
  let loaded = false
  const boot = () => {
    if (loaded) return
    loaded = true
    void import(__SEARCH__).then((m) => m.initSearch(sForm, sInput))
  }
  sInput.addEventListener("focus", boot, { once: true })
  sInput.addEventListener("input", boot, { once: true })
  d.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
    const t = e.target as HTMLElement | null
    if (t && (t.matches("input,textarea,select") || t.isContentEditable)) return
    e.preventDefault()
    boot()
    openFiles()
    sInput.focus()
  })
}

if (matchMedia("(hover:hover) and (pointer:fine)").matches && CSS.supports("position-area", "bottom") && $("a.file")) {
  const onHover = (e: Event) => {
    const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a.file") : null
    if (!link) return
    d.removeEventListener("pointerover", onHover)
    void import(__PEEK__).then((m) => m.initPeek(link))
  }
  d.addEventListener("pointerover", onHover)
}
