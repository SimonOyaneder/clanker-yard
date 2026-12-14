// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { App } from "@/App"
import { browserHost } from "@/browser-host"
import { createMemoryAppData } from "@/demo/memory-app-data"

afterEach(() => {
  cleanup()
  window.history.replaceState(null, "", "/")
  localStorage.clear()
  vi.unstubAllGlobals()
})

test("un enlace abre el proyecto incluso en móvil y Atrás y Adelante restauran la pestaña y su URL", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const url = "/?view=projects&project=soporte&tab=settings"
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  window.history.replaceState(null, "", url)
  render(<App appData={createMemoryAppData()} host={browserHost} />)
  await screen.findByRole("heading", { name: "SOPORTE" })
  await screen.findByRole("tab", { name: "Ajustes", selected: true })
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Operación" }), { button: 0 })
  const operation = "?view=projects&project=soporte"
  expect(window.location.search).toBe(operation)
  window.history.back()
  await screen.findByRole("tab", { name: "Ajustes", selected: true })
  expect(window.location.search).toBe(url.slice(1))
  window.history.forward()
  await screen.findByRole("tab", { name: "Operación", selected: true })
  expect(window.location.search).toBe(operation)
})

test("Proyectos en la barra móvil siempre vuelve a la lista, aunque haya un proyecto guardado", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  localStorage.setItem("clanker.slug", JSON.stringify("soporte"))
  render(<App appData={createMemoryAppData()} host={browserHost} />)

  const nav = within(screen.getByRole("navigation", { name: "Navegación principal" }))
  const projectsTab = nav.getByRole("button", { name: "Proyectos" })
  const main = () => within(screen.getByRole("main"))
  const heading = () => main().findByRole("heading", { name: "Proyectos" })

  expect(await heading()).toBeTruthy()
  const active = await main().findByRole("button", { name: /^Boundaries de engines/ })
  const activity = within(active)
  expect(activity.getByText("activo")).toBeTruthy()
  expect(await activity.findByText("1 corrida en curso")).toBeTruthy()
  expect(activity.getByText("2 estacionadas")).toBeTruthy()
  expect(await activity.findByText("3 decisiones pendientes")).toBeTruthy()
  fireEvent.click(active)
  expect(await main().findByRole("heading", { name: "Boundaries de engines" })).toBeTruthy()
  fireEvent.click(projectsTab)

  await heading()
  const paused = await main().findByRole("button", { name: /^SOPORTE/ })
  expect(within(paused).getByText("pausado")).toBeTruthy()
  fireEvent.click(paused)
  expect(await main().findByRole("heading", { name: "SOPORTE" })).toBeTruthy()
  fireEvent.click(projectsTab)

  await heading()
  fireEvent.click(nav.getByRole("button", { name: /^Bandeja/ }))
  fireEvent.click(projectsTab)
  expect(await heading()).toBeTruthy()
  expect(main().queryByRole("tab", { name: "Operación" })).toBeNull()
})

test.each([true, false])("deslizar desde el borde usa el historial solo en la app instalada (%s)", async (installed) => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  render(<App appData={createMemoryAppData()} host={{ ...browserHost, edgeSwipeNavigation: installed }} />)
  const main = () => within(screen.getByRole("main"))
  fireEvent.click(await main().findByRole("button", { name: /^SOPORTE/ }))
  await main().findByRole("heading", { name: "SOPORTE" })

  const swipe = (from: number, to: number, dy = 0, cancelled = false) => {
    const target = screen.getByRole("main")
    const at = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y })
    fireEvent.touchStart(target, { touches: [at(from, 100)] })
    fireEvent.touchMove(target, { touches: [at(to, 100 + dy)] })
    if (cancelled) fireEvent.touchCancel(target)
    fireEvent.touchEnd(target, { changedTouches: [at(to, 100 + dy)] })
  }

  swipe(100, 210)
  swipe(12, 145, 200)
  swipe(12, 145, 0, true)
  expect(main().getByRole("heading", { name: "SOPORTE" })).toBeTruthy()

  swipe(12, 145)
  if (!installed) {
    expect(main().getByRole("heading", { name: "SOPORTE" })).toBeTruthy()
    return
  }
  // popstate llega después del gesto y cambia el elemento main.
  await screen.findByRole("heading", { name: "Proyectos" })
  swipe(window.innerWidth - 12, window.innerWidth - 145)
  expect(await screen.findByRole("heading", { name: "SOPORTE" })).toBeTruthy()
})
