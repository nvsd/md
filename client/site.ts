// Core site entry script: tiny initial payload; heavy optional features lazy-load only when needed.
import type { ModelContext } from "./webmcp"

const d = document, w = window
const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = d) => r.querySelector<T>(s)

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
      for (const film of more.querySelectorAll<HTMLVideoElement>("video[muted]")) film.play().catch(() => {})
    }, { once: true })
  }
}

// ---------- lazy-loaded features ----------

declare const __WEBMCP__: string, __REVIEW__: string, __TIMELINE__: string

const mc = (d as Document & { modelContext?: ModelContext }).modelContext ?? (navigator as Navigator & { modelContext?: ModelContext }).modelContext
if (mc) void import(__WEBMCP__).then((m) => m.initWebMcp(mc))

const timeline = $<HTMLElement>("main.tl")
if (timeline) void import(__TIMELINE__).then((m) => m.initTimeline(timeline))

const deck = $<HTMLElement>(".deck")
if (deck) void import(__REVIEW__).then((m) => m.initReview(deck))
