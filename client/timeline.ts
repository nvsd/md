// The homepage timeline once it's on the page: the header that shrinks into a bar as you scroll, the
// project filter, "more" on a day, and pictures at full size. The Worker has already drawn everything.
import { dayLabel, type Lane, type Metric, ridgeFill, ridgePath, ridges, rowTotal, type Timeline, timelineHtml } from "../src/timeline"

declare const __LANES__: Lane[]

export function initTimeline(main: HTMLElement) {
  const d = document, w = window
  const head = main.querySelector<HTMLElement>(".hd")
  const days = main.querySelector<HTMLElement>("[data-timeline]")
  if (!head || !days) return
  const bar = head.querySelector<HTMLElement>("[data-week]")
  const more = new Set<string>()
  let lane: number | null = null
  let metric: Metric = "commits"

  let data: Promise<Timeline> | undefined
  const load = () => (data ??= fetch("/api/timeline")
    .then((r) => (r.ok ? (r.json() as Promise<Timeline>) : Promise.reject(new Error(`timeline ${r.status}`))))
    .catch((err) => { data = undefined; throw err }))

  // ---------- the header and its bar ----------

  // 0 at the top of the page, 1 once the header has become the bar. The glass waits until everything
  // fits inside the bar's final height.
  const scrolled = () => {
    const css = getComputedStyle(head), px = (v: string) => Number.parseFloat(css.getPropertyValue(v))
    const inner = head.parentElement!
    const from = inner.getBoundingClientRect().top + Number.parseFloat(getComputedStyle(inner).paddingTop)
    const p = (12 - from) / px("--d")
    head.style.setProperty("--p", String(Math.min(1, Math.max(0, p))))
    head.toggleAttribute("data-bar", p >= px("--at"))
  }
  let queued = false
  const onScroll = () => {
    if (queued) return
    queued = true
    requestAnimationFrame(() => { queued = false; scrolled() })
  }
  w.addEventListener("scroll", onScroll, { passive: true })
  w.addEventListener("resize", onScroll)
  scrolled()

  // ---------- the filter and "more" ----------

  const draw = async () => {
    const t = await load()
    const open = new Set([...days.querySelectorAll<HTMLElement>("details[data-id][open]")].map((el) => el.dataset.id!))
    days.innerHTML = timelineHtml(t, __LANES__, { metric, lane, more, open })
    for (const b of head.querySelectorAll<HTMLElement>("[data-lane]")) b.setAttribute("aria-pressed", String(Number(b.dataset.lane) === lane))
    if (bar) bar.hidden = lane !== null
  }

  head.addEventListener("submit", (e) => {
    const button = (e as SubmitEvent).submitter
    if (!button?.dataset.lane) return
    e.preventDefault()
    const pressed = Number(button.dataset.lane), before = lane
    lane = lane === pressed ? null : pressed
    draw().then(() => {
      // The list is a different length now, so from further down start again at its newest day.
      const top = Number.parseFloat(getComputedStyle(head).getPropertyValue("--d")) + main.offsetTop + 60
      if (w.scrollY > top) w.scrollTo(0, top)
      scrolled()
    }, () => { lane = before; location.href = `/build-log?project=${encodeURIComponent(__LANES__[pressed].name)}` })
  })

  days.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null
    const button = t?.closest<HTMLElement>("[data-more]")
    if (button) {
      const id = button.dataset.more!, y = button.getBoundingClientRect().top
      const opening = !more.delete(id)
      if (opening) more.add(id)
      draw().then(() => {
        const again = days.querySelector<HTMLElement>(`[data-more="${id}"]`)
        again?.focus({ preventScroll: true })
        if (!opening && again) w.scrollBy(0, again.getBoundingClientRect().top - y)
        scrolled()
      }, () => { location.href = "/build-log" })
      return
    }
    const tab = t?.closest<HTMLElement>("[data-metric]")
    if (tab) return void load().then((data) => change(data, tab.dataset.metric as Metric), () => {})
    const link = t?.closest<HTMLAnchorElement>("a[data-zoom]")
    if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault()
      zoom(link)
    }
  })

  // Have the rest of the timeline at hand before anyone reaches for it.
  if ("requestIdleCallback" in w) w.requestIdleCallback(() => void load().catch(() => {}), { timeout: 3000 })
  else setTimeout(() => void load().catch(() => {}), 1000)

  // ---------- the graph ----------

  // Lines move from one shape to the next, and start from where they are if you switch again midway.
  const graphRows = () => [...days.querySelectorAll<HTMLElement>("[data-row]")].map((el) => ({ el, row: Number(el.dataset.row) }))
  let shape: number[][] | undefined, frame = 0
  function change(t: Timeline, next: Metric) {
    if (next === metric) return
    const from = shape ?? ridges(t.graph, metric), to = ridges(t.graph, next), began = performance.now()
    const length = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 420
    metric = next
    for (const b of days!.querySelectorAll<HTMLElement>("[data-metric]")) b.setAttribute("aria-pressed", String(b.dataset.metric === metric))
    for (const el of days!.querySelectorAll<HTMLElement>("[data-day]")) el.setAttribute("aria-label", dayLabel(t, __LANES__, metric, Number(el.dataset.day)))
    numbers(t)
    cancelAnimationFrame(frame)
    const step = (now: number) => {
      const p = length ? Math.min(1, Math.max(0, now - began) / length) : 1, e = 1 - (1 - p) ** 4
      const at = from.map((row, i) => row.map((h, j) => h + (to[i][j] - h) * e))
      for (const { el, row } of graphRows()) {
        el.querySelector(".rf")!.setAttribute("d", ridgeFill(at[row]))
        el.querySelector(".rl")!.setAttribute("d", ridgePath(t.graph, row, at[row]))
      }
      shape = p < 1 ? at : undefined
      if (p < 1) frame = requestAnimationFrame(step)
    }
    step(began)
  }

  // Pointing at a day shows its numbers in place of the totals.
  let day: number | undefined
  const numbers = (t: Timeline) => {
    for (const { el, row } of graphRows()) el.querySelector("b")!.textContent = rowTotal(t.graph, metric, row, day)
  }
  const point = (e: Event) => {
    const on = e.type === "pointerleave" || e.type === "focusout" || !(e.target instanceof Element) ? null : e.target.closest<HTMLElement>("[data-day]")
    const next = on ? Number(on.dataset.day) : undefined
    if (next === day) return
    day = next
    void load().then(numbers, () => {})
  }
  for (const type of ["pointerover", "pointerleave", "focusin", "focusout"]) days.addEventListener(type, point)

  // ---------- pictures ----------

  function zoom(link: HTMLAnchorElement) {
    const small = link.querySelector("img")!
    const box = d.createElement("dialog")
    box.className = "zoom"
    box.setAttribute("aria-label", small.alt)
    const close = d.createElement("button")
    close.type = "button"
    close.setAttribute("aria-label", "Close picture")
    const img = d.createElement("img")
    img.src = small.currentSrc || small.src
    img.alt = small.alt
    close.append(img)
    box.append(close)
    main.append(box)
    box.addEventListener("click", () => box.close())
    box.addEventListener("close", () => box.remove())
    box.showModal()
  }
}
