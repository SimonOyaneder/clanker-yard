// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeAll, expect, test, vi } from "vitest"
import { toast } from "sonner"
import { AppDataProvider, type AppData } from "@/app-data"
import { WorktreesSection } from "@/components/app-settings/worktrees-section"
import { TooltipProvider } from "@/components/ui/tooltip"
import { createMemoryAppData } from "@/demo/memory-app-data"
import { LiveProvider } from "@/hooks/use-live"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = () => {}
  Element.prototype.hasPointerCapture = () => false
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function setup(overrides: Partial<AppData> = {}) {
  const memory = createMemoryAppData(Date.parse("2026-12-15T12:00:00Z"))
  const data = { ...memory, ...overrides }
  render(
    <AppDataProvider value={data}>
      <TooltipProvider>
        <LiveProvider>
          <WorktreesSection />
        </LiveProvider>
      </TooltipProvider>
    </AppDataProvider>,
  )
  return data
}

const row = (branch: string) => screen.getByText(branch).closest("li")!

test("lista cada worktree con su PR y deshabilita Borrar en el que perdería trabajo", async () => {
  setup()
  await screen.findByText("ba-9198-host-interfaces")

  expect(within(row("ba-9198-host-interfaces")).getByText(/PR #4612 mergeado/)).toBeTruthy()
  expect(within(row("ba-9214-desacoplar-spei")).getByText(/se conserva: tiene commits sin pushear/)).toBeTruthy()
  expect(within(row("ba-9214-desacoplar-spei")).getByRole("button", { name: "Borrar" }).hasAttribute("disabled")).toBe(true)
  expect(within(row("ba-10084-evitar-recrear-cuentas")).getByRole("button", { name: "Borrar" }).hasAttribute("disabled")).toBe(false)
  expect(screen.getByText(/3 worktrees · 1 terminado disponible para borrar/)).toBeTruthy()
})

test("avisa qué copia venció y estima solo el espacio que libera Limpiar terminados", async () => {
  const rows = await createMemoryAppData().worktrees()
  setup({ worktrees: async () => rows.map((w) => ({ ...w, retained: !!w.blocked, sizeBytes: 128 * 1024 ** 2 })) })
  await screen.findByText(/Puedes liberar unos 128 MiB/)
  expect(within(row("ba-9214-desacoplar-spei")).getByText(/128 MiB · Venció el plazo de 7 días/)).toBeTruthy()
})

test("Limpiar terminados borra solo los terminados que se pueden borrar, tras confirmar", async () => {
  const data = setup()
  const removeWorktrees = vi.spyOn(data, "removeWorktrees")
  await screen.findByText("ba-9198-host-interfaces")

  fireEvent.click(screen.getByRole("button", { name: "Limpiar terminados" }))
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Borrar" }))

  await waitFor(() => expect(removeWorktrees).toHaveBeenCalledWith(["ws_01JD00000000000000000000W1"]))
  await waitFor(() => expect(screen.queryByText("ba-9198-host-interfaces")).toBeNull())
  expect(toast.success).toHaveBeenCalledWith("Se borró 1 worktree")
  expect(screen.getByText("ba-9214-desacoplar-spei")).toBeTruthy()
})

test("borrar uno con el PR abierto avisa que el core lo puede volver a crear", async () => {
  const data = setup()
  const removeWorktrees = vi.spyOn(data, "removeWorktrees")
  await screen.findByText("ba-10084-evitar-recrear-cuentas")

  fireEvent.click(within(row("ba-10084-evitar-recrear-cuentas")).getByRole("button", { name: "Borrar" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(within(dialog).getByText(/Su PR sigue abierto/)).toBeTruthy()
  fireEvent.click(within(dialog).getByRole("button", { name: "Borrar" }))

  await waitFor(() => expect(removeWorktrees).toHaveBeenCalledWith(["ws_01JD00000000000000000000W3"]))
})
