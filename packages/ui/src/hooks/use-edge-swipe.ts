import { useEffect } from "react"
import { isTypingTarget, overlayOpen } from "@/lib/keys"
import type { NavHistory } from "./use-nav-history"

const EDGE_PX = 28
const INTENT_PX = 10
const SWIPE_PX = 72
type Navigation = Pick<NavHistory<object>, "goBack" | "goForward" | "canGoBack" | "canGoForward">

function scrollsHorizontally(target: Element): boolean {
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) return true
  }
  return false
}

/** Desde el borde izquierdo vuelve atrás, desde el derecho avanza. Cede el gesto al scroll y al canvas. */
export function useEdgeSwipe(enabled: boolean, { canGoBack, canGoForward, goBack, goForward }: Navigation) {
  useEffect(() => {
    if (!enabled || (!canGoBack && !canGoForward)) return
    let gesture: { id: number; x: number; y: number; direction: 1 | -1; claimed: boolean } | undefined

    const cancel = () => { gesture = undefined }
    const start = ({ touches, target }: TouchEvent) => {
      cancel()
      const touch = touches[0]
      if (touches.length !== 1 || !touch || !(target instanceof Element)) return
      const { identifier, clientX, clientY } = touch
      const left = clientX <= EDGE_PX && canGoBack
      const right = clientX >= window.innerWidth - EDGE_PX && canGoForward
      if (!left && !right) return
      if (overlayOpen() || isTypingTarget(target, [".react-flow"]) || scrollsHorizontally(target)) return
      gesture = { id: identifier, x: clientX, y: clientY, direction: left ? 1 : -1, claimed: false }
    }
    const move = (event: TouchEvent) => {
      if (!gesture) return
      const touch = event.touches[0]
      if (event.touches.length !== 1 || touch?.identifier !== gesture.id) return cancel()
      if (!gesture.claimed) {
        const dx = (touch.clientX - gesture.x) * gesture.direction
        const dy = Math.abs(touch.clientY - gesture.y)
        if (Math.max(Math.abs(dx), dy) < INTENT_PX) return
        if (dx < dy * 1.5 || dx < INTENT_PX || !event.cancelable) return cancel()
        gesture.claimed = true
      }
      event.preventDefault()
    }
    const end = (event: TouchEvent) => {
      const swipe = gesture
      cancel()
      const touch = event.changedTouches[0]
      if (!swipe?.claimed || touch?.identifier !== swipe.id || overlayOpen()) return
      const dx = (touch.clientX - swipe.x) * swipe.direction
      const dy = Math.abs(touch.clientY - swipe.y)
      if (dx < SWIPE_PX || dx < dy * 1.5) return
      if (swipe.direction === 1) goBack()
      else goForward()
    }

    window.addEventListener("touchstart", start, { passive: true })
    window.addEventListener("touchmove", move, { passive: false })
    window.addEventListener("touchend", end, { passive: true })
    window.addEventListener("touchcancel", cancel, { passive: true })
    return () => {
      window.removeEventListener("touchstart", start)
      window.removeEventListener("touchmove", move)
      window.removeEventListener("touchend", end)
      window.removeEventListener("touchcancel", cancel)
    }
  }, [enabled, canGoBack, canGoForward, goBack, goForward])
}
