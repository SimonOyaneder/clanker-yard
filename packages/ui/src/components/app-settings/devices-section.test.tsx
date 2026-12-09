// @vitest-environment jsdom
import type { Device, PendingPairing } from "@clanker/api"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeAll, expect, test, vi } from "vitest"
import { AppDataProvider, type AppData } from "@/app-data"
import { AppSettingsView } from "@/components/app-settings/app-settings-view"
import { TooltipProvider } from "@/components/ui/tooltip"
import { createMemoryAppData } from "@/demo/memory-app-data"
import { LiveProvider } from "@/hooks/use-live"
import { HostProvider, type ConnectionLink, type ConnectionState, type CoreTarget, type Host } from "@/host"
import { AppActionsContext, type AppActions } from "@/lib/app-context"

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

const mac: Device = { id: "dvc_00000000000000000000000001", name: "Mac", approvedBy: "server", scope: "app", createdAt: Date.parse("2026-12-09T14:00:00Z"), lastSeenAt: null }
const iphone: PendingPairing = { code: "ABCD2345", name: "iPhone", scope: "app", createdAt: Date.parse("2026-12-09T14:00:00Z"), expiresAt: Date.parse("2026-12-09T14:10:00Z") }

const link = (target: CoreTarget): ConnectionLink => {
  const state: ConnectionState = { target, pairing: { status: "idle" } }
  return {
    state: () => state,
    subscribe: () => () => {},
    pair: vi.fn(),
    cancelPairing: vi.fn(),
    useLocal: vi.fn(),
  }
}

async function setup(overrides: Partial<AppData>, host: Partial<Host> = {}) {
  const memory = createMemoryAppData(Date.parse("2026-12-09T12:00:00Z"))
  const data = { ...memory, ...overrides }
  const actions = { setLanes: vi.fn(), openConnection: vi.fn() }
  render(
    <AppDataProvider value={data}>
      <HostProvider value={{ openExternal: vi.fn(), ...host } as unknown as Host}>
        <AppActionsContext.Provider value={actions as unknown as AppActions}>
          <TooltipProvider>
            <LiveProvider>
              <AppSettingsView />
            </LiveProvider>
          </TooltipProvider>
        </AppActionsContext.Provider>
      </HostProvider>
    </AppDataProvider>,
  )
  await screen.findByRole("region", { name: "Carriles" })
  return { data, actions }
}

test("un core local no muestra Dispositivos, y sin elegir conexión tampoco esa sección", async () => {
  await setup({})
  expect(screen.queryByRole("region", { name: "Dispositivos" })).toBeNull()
  expect(screen.queryByRole("region", { name: "Conexión al core" })).toBeNull()
})

test("en modo servidor lista los dispositivos, aprueba una solicitud y revoca con confirmación", async () => {
  const approvePairing = vi.fn(async () => ({ ...mac, id: "dvc_00000000000000000000000002" as const, name: "iPhone", approvedBy: "app" as const }))
  const revokeDevice = vi.fn(async () => {})
  const memory = createMemoryAppData(Date.parse("2026-12-09T12:00:00Z"))
  await setup({
    coreInfo: async () => ({ ...(await memory.coreInfo()), publicUrl: "https://clanker.example.ts.net" }),
    devices: async () => ({ devices: [mac, { ...mac, id: "dvc_00000000000000000000000003", name: "Claude Code", scope: "mcp" }], pending: [iphone] }),
    approvePairing,
    revokeDevice,
  })

  const section = await screen.findByRole("region", { name: "Dispositivos" })
  expect(within(section).getByText(/modo servidor en https:\/\/clanker.example.ts.net/)).toBeTruthy()
  const pending = await within(section).findByRole("list", { name: "Esperando aprobación" })
  expect(within(pending).getByText("ABCD2345")).toBeTruthy()

  fireEvent.click(within(pending).getByRole("button", { name: "Aprobar" }))
  await waitFor(() => expect(approvePairing).toHaveBeenCalledWith("ABCD2345"))

  expect(within(section).getAllByText("solo MCP")).toHaveLength(1)
  fireEvent.click(within(section).getAllByRole("button", { name: "Revocar" })[0]!)
  const dialog = await screen.findByRole("alertdialog")
  expect(within(dialog).getByText(/Su llave deja de valer al instante/)).toBeTruthy()
  fireEvent.click(within(dialog).getByRole("button", { name: "Revocar" }))
  await waitFor(() => expect(revokeDevice).toHaveBeenCalledWith(mac.id))
})

test("con el host que deja elegir, muestra a qué core está conectada y abre el diálogo para cambiarlo", async () => {
  const { actions } = await setup({}, { connection: link({ mode: "remote", url: "https://clanker.example.ts.net", name: "Mac" }) })

  const section = screen.getByRole("region", { name: "Conexión al core" })
  expect(within(section).getByText("https://clanker.example.ts.net")).toBeTruthy()
  expect(within(section).getByText(/Emparejada como “Mac”/)).toBeTruthy()
  fireEvent.click(within(section).getByRole("button", { name: "Cambiar" }))
  expect(actions.openConnection).toHaveBeenCalled()
})
