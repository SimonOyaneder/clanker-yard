// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeAll, expect, test, vi } from "vitest"
import { AppDataProvider, type AppData } from "@/app-data"
import { SendToInboxDialog } from "@/components/send-to-inbox-dialog"
import { createMemoryAppData } from "@/demo/memory-app-data"

const NOW = Date.parse("2026-11-15T12:00:00Z")

// Radix pide pointer capture y hace scroll: jsdom no tiene nada de eso.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = () => {}
  Element.prototype.hasPointerCapture = () => false
})
afterEach(cleanup)

function setup(override: Partial<AppData> = {}) {
  const data = createMemoryAppData(NOW)
  const sendToInbox = vi.fn<AppData["sendToInbox"]>((input) => data.sendToInbox(input))
  const onSent = vi.fn()
  const onOpenConnections = vi.fn()
  render(
    <AppDataProvider value={{ ...data, sendToInbox, ...override }}>
      <SendToInboxDialog open onOpenChange={() => {}} onSent={onSent} onOpenConnections={onOpenConnections} />
    </AppDataProvider>,
  )
  return { data, sendToInbox, onSent, onOpenConnections }
}

const fillIssue = (text: string) => fireEvent.change(screen.getByLabelText("Issue de Linear"), { target: { value: text } })
const send = () => fireEvent.click(screen.getByRole("button", { name: "Mandar al inbox" }))

test("sin repo elegido manda solo la issue y avisa con el inbox donde quedó", async () => {
  const { sendToInbox, onSent } = setup()
  expect(screen.getByRole("button", { name: "Mandar al inbox" })).toHaveProperty("disabled", true)

  fillIssue("  https://linear.app/fintoc/issue/ENG-42/algo ")
  send()

  await waitFor(() => expect(onSent).toHaveBeenCalled())
  expect(sendToInbox).toHaveBeenCalledWith({ issue: "https://linear.app/fintoc/issue/ENG-42/algo" })
  expect(onSent.mock.calls[0]![0]).toMatchObject({ project: { kind: "inbox" }, issue: { ref: { key: "ENG-42" } } })
})

test("con un repo elegido lo manda junto a la issue", async () => {
  const { data, sendToInbox } = setup()
  const [{ repo }] = await data.repos()
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Repo" })).toBeTruthy())

  fillIssue("ENG-7")
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Repo" }), { key: "Enter" })
  fireEvent.click(await screen.findByRole("option", { name: repo.name }))
  send()

  await waitFor(() => expect(sendToInbox).toHaveBeenCalledWith({ issue: "ENG-7", repo: repo.id }))
})

test("un rechazo del core se muestra tal cual y, si falta Linear, lleva a Conexiones", async () => {
  const { onSent, onOpenConnections } = setup({
    sendToInbox: () => Promise.reject(new Error("Linear no está conectado: conéctalo en Conexiones para mandar issues al inbox.")),
  })

  fillIssue("ENG-1")
  send()

  expect((await screen.findByRole("alert")).textContent).toContain("Linear no está conectado")
  fireEvent.click(screen.getByRole("button", { name: "Ir a Conexiones" }))
  expect(onOpenConnections).toHaveBeenCalled()
  expect(onSent).not.toHaveBeenCalled()
})
