// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { ConnectionDialog } from "@/components/connection/connection-dialog"
import type { ConnectionLink, ConnectionState } from "@/host"

afterEach(cleanup)

function link(initial: ConnectionState, useLocal = true) {
  let state = initial
  const listeners = new Set<() => void>()
  const l: ConnectionLink & { set(next: ConnectionState): void } = {
    state: () => state,
    subscribe(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    pair: vi.fn(),
    cancelPairing: vi.fn(),
    ...(useLocal ? { useLocal: vi.fn() } : {}),
    set(next) {
      state = next
      for (const cb of listeners) cb()
    },
  }
  return l
}

test("pide el emparejamiento con la URL y el nombre, y muestra el comando para aprobarlo", () => {
  const l = link({ target: { mode: "local" }, pairing: { status: "idle" } })
  render(<ConnectionDialog link={l} open onOpenChange={() => {}} />)

  expect(screen.getByText(/usa el core de este computador/)).toBeTruthy()
  fireEvent.change(screen.getByLabelText("URL del servidor"), { target: { value: "https://clanker.example.ts.net" } })
  fireEvent.change(screen.getByLabelText("Nombre de este dispositivo"), { target: { value: "Mac de Ana" } })
  fireEvent.click(screen.getByRole("button", { name: /Emparejar con el servidor/ }))
  expect(l.pair).toHaveBeenCalledWith({ url: "https://clanker.example.ts.net", name: "Mac de Ana" })

  act(() => l.set({ target: { mode: "local" }, pairing: { status: "waiting", url: "https://clanker.example.ts.net", code: "ABCD2345", expiresAt: Date.now() + 600_000 } }))
  expect(screen.getByTestId("pair-command").textContent).toBe("sudo clanker-pair ABCD2345")
  fireEvent.click(screen.getByRole("button", { name: "Cancelar" }))
  expect(l.cancelPairing).toHaveBeenCalled()
})

test("muestra por qué falló y, conectada a un servidor, ofrece volver al core local", () => {
  const l = link({ target: { mode: "remote", url: "https://clanker.example.ts.net", name: "Mac" }, pairing: { status: "failed", message: "El código venció" } })
  render(<ConnectionDialog link={l} open onOpenChange={() => {}} />)

  expect(screen.getByRole("alert").textContent).toBe("El código venció")
  fireEvent.click(screen.getByRole("button", { name: /Usar el core de este computador/ }))
  expect(l.useLocal).toHaveBeenCalled()
})

test("sin core local (una web) no ofrece volver a él", () => {
  render(<ConnectionDialog link={link({ target: { mode: "remote", url: "https://x", name: "web" }, pairing: { status: "idle" } }, false)} open onOpenChange={() => {}} />)
  expect(screen.queryByRole("button", { name: /Usar el core de este computador/ })).toBeNull()
})
