// /review swipe deck, lazy-loaded only when .deck is present on the page.
export function initReview(deck: HTMLElement) {
  const d = document, l = location
  const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = d) => r.querySelector<T>(s)
  const countEl = $<HTMLElement>("[data-pending-count]")
  const history: { card: HTMLElement; id: string }[] = []
  let busy = false
  const topCard = () => $<HTMLElement>(":scope > .card", deck)

  const updateCount = () => {
    const n = deck.querySelectorAll(":scope > .card").length
    if (countEl) countEl.textContent = String(n)
    if (!n && !$(".muted", deck)) {
      const p = d.createElement("p")
      p.className = "muted"
      p.textContent = "Nothing waiting."
      deck.replaceWith(p)
    }
  }

  const post = (id: string, action: string) =>
    fetch(`/review/${id}/${action}`, { method: "POST", headers: { accept: "application/json" } }).catch(() => null)

  const swipe = async (card: HTMLElement, action: "approve" | "reject") => {
    const id = card.dataset.id
    if (busy || !id) return
    if (action === "approve" && card.dataset.blocked === "1") {
      card.style.removeProperty("--dx")
      card.classList.remove("shake")
      void card.offsetWidth
      card.classList.add("shake")
      return
    }
    busy = true
    card.style.removeProperty("--dx")
    const cls = action === "approve" ? "swipe-right" : "swipe-left"
    card.classList.add(cls)
    const [res] = await Promise.all([post(id, action), new Promise((r) => setTimeout(r, 200))])
    card.classList.remove(cls)
    if (res?.ok) {
      card.remove()
      history.push({ card, id })
      updateCount()
    }
    busy = false
  }

  const undoLast = async () => {
    if (busy || !history.length) return
    const last = history.pop()!
    busy = true
    const res = await post(last.id, "undo")
    if (res?.ok) {
      if (!deck.isConnected) l.reload()
      else { deck.prepend(last.card); updateCount() }
    } else history.push(last)
    busy = false
  }

  let sx = 0, sy = 0, dx = 0, dragging = false, active: HTMLElement | null = null
  deck.addEventListener("pointerdown", (e) => {
    if (busy || e.button > 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest("button,a,input,summary")) return
    const top = topCard()
    if (!top?.contains(target)) return
    active = top; sx = e.clientX; sy = e.clientY; dx = 0; dragging = false
    top.setPointerCapture(e.pointerId)
  })
  deck.addEventListener("pointermove", (e) => {
    if (!active) return
    const mx = e.clientX - sx, my = e.clientY - sy
    if (!dragging) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return
      if (Math.abs(my) > Math.abs(mx)) { active = null; return }
      dragging = true
      active.classList.add("dragging")
    }
    active.style.setProperty("--dx", String(dx = mx))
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
  d.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
    const t = e.target as HTMLElement | null
    if (t && (t.matches("input,textarea,select") || t.isContentEditable)) return
    const top = topCard()
    if ((e.key === "ArrowRight" || e.key === "d") && top) { e.preventDefault(); void swipe(top, "approve") }
    else if ((e.key === "ArrowLeft" || e.key === "a") && top) { e.preventDefault(); void swipe(top, "reject") }
    else if (e.key === "z" && !e.shiftKey) { e.preventDefault(); void undoLast() }
  })
}
