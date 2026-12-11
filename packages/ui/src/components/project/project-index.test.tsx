// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { App } from "@/App"
import { browserHost } from "@/browser-host"
import { createMemoryAppData } from "@/demo/memory-app-data"

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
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
