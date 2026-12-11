import { createClient, newDeviceKey, pairingStatus, requestPairing } from "@clanker/api"
import { StrictMode, useEffect, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { App } from "@/App"
import { browserHost } from "@/browser-host"
import type { Host } from "@/host"
import { pairCommand } from "@/components/connection/connection-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { createCoreAppData } from "@/core-app-data"
import { followSystemTheme } from "@/lib/system-theme"
import { messageOf } from "@/lib/utils"
import "@/styles/globals.css"

type Screen = "checking" | "pair" | "connected" | "unavailable"

const webHost: Host = {
  ...browserHost,
  edgeSwipeNavigation: window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true,
}

function YardWeb() {
  const [screen, setScreen] = useState<Screen>("checking")
  const [name, setName] = useState("Navegador")
  const [waiting, setWaiting] = useState(false)
  const [code, setCode] = useState<string>()
  const [error, setError] = useState<string>()
  const attempt = useRef<AbortController | null>(null)
  const connected = screen === "connected"
  useEffect(() => connected ? undefined : followSystemTheme(), [connected])
  const { client, appData } = useMemo(() => {
    const client = createClient({
      url: `${window.location.origin}/rpc`,
      origin: "ui",
      fetch: async (request, init) => {
        const response = await fetch(request, init)
        if (response.status === 401) setScreen("pair")
        return response
      },
    })
    return { client, appData: createCoreAppData(client) }
  }, [])

  useEffect(() => {
    const check = new AbortController()
    void client.system.health({}, { signal: check.signal }).then(
      () => { if (!check.signal.aborted) setScreen("connected") },
      () => { if (!check.signal.aborted) setScreen((current) => current === "pair" ? current : "unavailable") },
    )
    return () => {
      check.abort()
      attempt.current?.abort()
    }
  }, [client])

  async function pair() {
    attempt.current?.abort()
    const controller = new AbortController()
    attempt.current = controller
    const { signal } = controller
    const origin = window.location.origin
    const fetchPair: typeof fetch = (request, init) => fetch(request, { ...init, signal })
    setError(undefined)
    setCode(undefined)
    setWaiting(true)
    try {
      const { key, keyHash } = await newDeviceKey()
      const ticket = await requestPairing(origin, { name, keyHash }, fetchPair)
      if (signal.aborted) return
      setCode(ticket.code)
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        if (signal.aborted) return
        const status = await pairingStatus(origin, ticket.code, keyHash, fetchPair)
        if (status === "pending") continue
        if (status === "expired") throw new Error("El código venció. Pide uno nuevo.")
        if (status !== "approved") throw new Error("El servidor ya no reconoce este código. Pide uno nuevo.")
        const response = await fetchPair("/web-session", { method: "POST", headers: { authorization: `Bearer ${key}` } })
        if (!response.ok) throw new Error("No se pudo iniciar la sesión. Vuelve a emparejar este navegador.")
        await client.system.health({}, { signal })
        if (!signal.aborted) setScreen("connected")
        return
      }
    } catch (error) {
      if (!signal.aborted) setError(messageOf(error))
    } finally {
      if (!signal.aborted) {
        setCode(undefined)
        setWaiting(false)
      }
    }
  }

  if (screen === "connected") return <App appData={appData} host={webHost} />
  return (
    <main className="mx-auto flex h-full max-w-md flex-col overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6">
      <div className="my-auto space-y-4">
        <h1 className="text-2xl font-semibold">Clanker Yard</h1>
        {screen === "checking" && <p role="status">Conectando con el servidor…</p>}
        {screen === "unavailable" && (
          <>
            <p role="alert">No se pudo conectar con el servidor.</p>
            <Button className="min-h-11" onClick={() => window.location.reload()}>Reintentar</Button>
          </>
        )}
        {screen === "pair" && (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void pair() }}>
            <div className="space-y-2">
              <Label htmlFor="device-name">Nombre de este navegador</Label>
              <Input id="device-name" className="min-h-11 text-foreground" value={name} maxLength={60} disabled={waiting} onChange={(event) => setName(event.target.value)} />
            </div>
            {waiting ? (
              <>
                <div role="status" className="space-y-2 text-sm">
                  {code ? (
                    <>
                      <p>Aprueba el código en Ajustes &gt; Dispositivos desde la app, o ejecuta este comando en el servidor:</p>
                      <code className="block rounded-md border bg-muted px-3 py-2 break-all select-all">{pairCommand(code)}</code>
                      <p>Esperando la aprobación…</p>
                    </>
                  ) : <p>Solicitando un código…</p>}
                </div>
                <Button type="button" variant="outline" className="min-h-11" onClick={() => {
                  attempt.current?.abort()
                  setWaiting(false)
                  setCode(undefined)
                }}>Cancelar</Button>
              </>
            ) : <Button type="submit" className="min-h-11" disabled={!name.trim()}>Emparejar navegador</Button>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </form>
        )}
      </div>
    </main>
  )
}

createRoot(document.getElementById("root")!).render(<StrictMode><YardWeb /></StrictMode>)
