import { useSyncExternalStore } from "react"

// Same breakpoint as Tailwind's lg. On narrow screens, show one panel at a time.
const WIDE = "(min-width: 64rem)"

function subscribe(onChange: () => void) {
  const query = window.matchMedia?.(WIDE)
  query?.addEventListener("change", onChange)
  return () => query?.removeEventListener("change", onChange)
}

const getSnapshot = () => window.matchMedia?.(WIDE).matches ?? true
const getServerSnapshot = () => true

export function useWideLayout() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
