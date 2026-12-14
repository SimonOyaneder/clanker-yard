// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { useState } from "react"
import { afterEach, expect, test } from "vitest"
import { useNavHistory } from "./use-nav-history"

afterEach(() => {
  cleanup()
  window.history.replaceState(null, "")
})

function useNavigation(browser: boolean) {
  const [here, apply] = useState({ view: "projects" })
  return { ...useNavHistory(here, apply, (a, b) => a.view === b.view, browser), ...here }
}

test("el navegador y Yard recorren el mismo historial sin repetir vistas ni selecciones", async () => {
  const { result } = renderHook(() => useNavigation(true))
  act(() => result.current.go({ view: "inbox" }))
  act(() => result.current.replace({ view: "decision" }))
  act(() => result.current.go({ view: "decision" }))
  act(() => result.current.go({ view: "prs" }))
  window.history.back()
  await waitFor(() => expect(result.current.view).toBe("decision"))
  act(() => result.current.goBack())
  await waitFor(() => expect(result.current.view).toBe("projects"))
  expect(result.current.canGoBack).toBe(false)
  window.history.forward()
  await waitFor(() => expect(result.current.view).toBe("decision"))
  act(() => result.current.goForward())
  await waitFor(() => expect(result.current.view).toBe("prs"))
  expect(result.current.canGoForward).toBe(false)
})

test("solo escritorio intercepta el botón de pulgar", () => {
  for (const browser of [true, false]) {
    const { result, unmount } = renderHook(() => useNavigation(browser))
    act(() => result.current.go({ view: "inbox" }))
    const up = new MouseEvent("mouseup", { button: 3, cancelable: true })
    act(() => { window.dispatchEvent(up) })
    expect(up.defaultPrevented).toBe(!browser)
    expect(result.current.view).toBe(browser ? "inbox" : "projects")
    unmount()
  }
})
