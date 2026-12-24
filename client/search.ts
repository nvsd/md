// Instant client-side search, lazy-loaded on input focus or '/' shortcut.
type Doc = { path: string; folder: string; title: string; description: string; date: string; updated: string; labels: string[]; text: string }

let indexPromise: Promise<Doc[]> | undefined
const loadIndex = () => (indexPromise ??= fetch("/search.json").then((r) => (r.ok ? (r.json() as Promise<Doc[]>) : [])).catch(() => []))

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
const toks = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? []

function edit1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, e = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++e > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  return e + (a.length - i) + (b.length - j) <= 1
}

function scoreField(words: string[], term: string): number {
  let s = 0
  for (const w of words) {
    if (w === term) s += 1
    else if (term.length >= 2 && w.startsWith(term)) s += 0.7
    else if (term.length >= 4 && w.includes(term)) s += 0.45
    else if (term.length >= 4 && w.length >= 4 && edit1(term, w)) s += 0.35
  }
  return s
}

function snippet(doc: Doc, terms: string[]): string {
  const clean = (doc.text || doc.description || "").replace(/\s+/g, " ").trim()
  if (!clean) return ""
  const low = clean.toLowerCase()
  let idx = -1
  for (const t of terms) { const i = low.indexOf(t); if (i !== -1 && (idx === -1 || i < idx)) idx = i }
  const start = idx === -1 ? 0 : Math.max(0, idx - 45)
  const slice = clean.slice(start, start + 140).trim()
  const raw = `${start > 0 ? "..." : ""}${slice}${start + 140 < clean.length ? "..." : ""}`
  const hl = [...new Set(terms.filter((t) => t.length >= 2))].sort((a, b) => b.length - a.length)
  if (!hl.length) return esc(raw)
  const re = new RegExp(`(${hl.join("|")})`, "gi")
  return raw.split(re).map((p, i) => (i % 2 === 1 ? `<mark>${esc(p)}</mark>` : esc(p))).join("")
}

export function initSearch(form: HTMLFormElement, input: HTMLInputElement) {
  const d = document
  const box = d.createElement("div")
  box.className = "live-results"
  box.hidden = true
  form.after(box)

  let selected = -1
  let docs: Doc[] = []
  void loadIndex().then((list) => { docs = list; if (input.value.trim()) render() })

  const items = () => [...box.querySelectorAll<HTMLAnchorElement>("a.result")]
  const setSel = (n: number) => {
    const list = items()
    if (!list.length) { selected = -1; return }
    selected = (n + list.length) % list.length
    list.forEach((a, i) => a.classList.toggle("is-active", i === selected))
    list[selected]?.scrollIntoView({ block: "nearest" })
  }

  const render = () => {
    const q = input.value.trim()
    if (!q) { box.hidden = true; box.innerHTML = ""; selected = -1; return }
    const terms = [...new Set(toks(q))].slice(0, 12)
    if (!terms.length) { box.hidden = true; return }
    const phrase = q.toLowerCase()
    const hits = docs.map((doc) => {
      const fTitle = toks(doc.title), fPath = toks(doc.path), fLabels = toks(doc.labels.join(" ")), fDesc = toks(doc.description), fBody = toks(doc.text)
      let score = 0
      for (const t of terms) {
        score += 5 * scoreField(fTitle, t) + 4 * scoreField(fPath, t) + 3.5 * scoreField(fLabels, t) + 2.5 * scoreField(fDesc, t) + scoreField(fBody, t)
      }
      if (score > 0) {
        if (doc.title.toLowerCase().includes(phrase)) score += 3
        else if (doc.path.toLowerCase().includes(phrase)) score += 2
      }
      return { doc, score }
    }).filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, 8)

    box.hidden = false
    selected = -1
    if (!hits.length) {
      box.innerHTML = `<p class="search-empty">Nothing matched "${esc(q)}".</p>`
      return
    }
    box.innerHTML = `<ul class="results">${hits.map(({ doc }) =>
      `<li><a class="result" href="/${esc(doc.path)}"><div class="result-head"><span class="result-title">${esc(doc.title)}</span><span class="result-meta">${esc(doc.updated || doc.date)}</span></div><span class="result-path">${esc(doc.path)}</span><p class="result-snippet">${snippet(doc, terms)}</p></a></li>`,
    ).join("")}</ul>`
  }

  input.addEventListener("input", render)
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (input.value) { input.value = ""; render() }
      else if (input.closest("dialog")) return // Esc closes the dialog.
      else input.blur()
      e.preventDefault()
    } else if (e.key === "ArrowDown" && !box.hidden) {
      e.preventDefault(); setSel(selected + 1)
    } else if (e.key === "ArrowUp" && !box.hidden) {
      e.preventDefault(); setSel(selected <= 0 ? items().length - 1 : selected - 1)
    } else if (e.key === "Enter" && selected >= 0) {
      const target = items()[selected]
      if (target) { e.preventDefault(); location.href = target.href }
    }
  })
}
