import { useEffect, useState, useSyncExternalStore } from "react"
import { Copy, Laptop, Loader2, Server } from "lucide-react"
import type { ConnectionLink, ConnectionState } from "@/host"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { copy } from "@/lib/clipboard"

export function useConnectionState(link: ConnectionLink): ConnectionState {
  return useSyncExternalStore(link.subscribe, link.state)
}

/** El comando que aprueba el código en el servidor (`scripts/server/clanker-pair`). */
export const pairCommand = (code: string) => `sudo clanker-pair ${code}`

// Elegir a qué core habla la app: el local o uno en modo servidor (`docs/server.md`). Emparejar pide un código
// que una persona aprueba en el servidor (o desde otro dispositivo ya emparejado, en Ajustes); al aprobarse la
// app se conecta sola y recarga la ventana.
export function ConnectionDialog({ link, open, onOpenChange }: { link: ConnectionLink; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { target, pairing } = useConnectionState(link)
  const [url, setUrl] = useState(target.mode === "remote" ? target.url : "")
  const [name, setName] = useState(target.mode === "remote" ? target.name : "Mac")

  useEffect(() => {
    if (!open && pairing.status !== "idle" && pairing.status !== "failed") link.cancelPairing()
  }, [open, pairing.status, link])

  const busy = pairing.status === "requesting" || pairing.status === "waiting"

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="wrap-anywhere">
        <DialogHeader>
          <DialogTitle>Conexión al core</DialogTitle>
          <DialogDescription>
            {target.mode === "local"
              ? "La app usa el core de este computador. Puedes conectarla a un core en modo servidor, por ejemplo uno en tu red de Tailscale."
              : `La app usa el core de ${target.url} como “${target.name}”.`}
          </DialogDescription>
        </DialogHeader>

        {pairing.status === "waiting" ? (
          <div className="space-y-3 text-sm">
            <p>
              Aprueba este código en el servidor. También puedes aprobarlo desde otro dispositivo ya emparejado, en Ajustes
              &gt; Dispositivos.
            </p>
            <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center">
              <code className="w-full min-w-0 flex-1 rounded-md border bg-muted/40 px-3 py-2 font-mono text-sm" data-testid="pair-command">
                {pairCommand(pairing.code)}
              </code>
              <Button size="icon" variant="outline" aria-label="Copiar el comando" onClick={() => copy(pairCommand(pairing.code), "el comando")}>
                <Copy />
              </Button>
            </div>
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-4 shrink-0 animate-spin" /> Esperando la aprobación. El código vence a las{" "}
              {new Date(pairing.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.
            </p>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              link.pair({ url, name })
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="core-url">URL del servidor</Label>
              <Input id="core-url" placeholder="https://clanker.tu-red.ts.net" value={url} onChange={(e) => setUrl(e.target.value)} disabled={busy} autoFocus />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="core-device-name">Nombre de este dispositivo</Label>
              <Input id="core-device-name" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
            </div>
            {pairing.status === "failed" ? (
              <p role="alert" className="text-sm text-destructive">
                {pairing.message}
              </p>
            ) : null}
            <Button type="submit" disabled={busy || url.trim() === "" || name.trim() === ""}>
              {busy ? <Loader2 className="animate-spin" /> : <Server />} Emparejar con el servidor
            </Button>
          </form>
        )}

        <DialogFooter>
          {busy ? (
            <Button variant="outline" onClick={link.cancelPairing}>
              Cancelar
            </Button>
          ) : null}
          {target.mode === "remote" && link.useLocal ? (
            <Button variant="outline" onClick={link.useLocal}>
              <Laptop /> Usar el core de este computador
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
