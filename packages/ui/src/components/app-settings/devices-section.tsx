import type { Device, DeviceScope, PendingPairing } from "@clanker/api"
import { Laptop, Server, Smartphone } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { useAppData } from "@/app-data"
import { Pill } from "@/components/common"
import { Section } from "@/components/settings-form/settings-fields"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useConnectionState } from "@/components/connection/connection-dialog"
import { useLiveQuery } from "@/hooks/use-live"
import { type ConnectionLink } from "@/host"
import { useAppActions } from "@/lib/app-context"
import { messageOf } from "@/lib/utils"

const when = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
const at = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

// ───────────────────────── Conexión al core

// A qué core habla esta app y cómo cambiarlo (`ConnectionDialog`). Solo donde el host deja elegir.
export function ConnectionSection({ link }: { link: ConnectionLink }) {
  const { target } = useConnectionState(link)
  const actions = useAppActions()
  return (
    <Section id="connection" title="Conexión al core" description="El core es el proceso que corre los agentes y guarda los datos. Puede ser el de este computador o uno en modo servidor, por ejemplo en tu red de Tailscale.">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-lg border px-3 py-2.5 sm:flex">
        {target.mode === "local" ? <Laptop className="size-4 flex-none text-muted-foreground" /> : <Server className="size-4 flex-none text-muted-foreground" />}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">{target.mode === "local" ? "Este computador" : target.url}</span>
          <span className="text-xs text-muted-foreground">
            {target.mode === "local" ? "La app lanza y vigila su propio core." : `Emparejada como “${target.name}”. Cerrar la app no detiene ese core.`}
          </span>
        </div>
        {actions.openConnection ? (
          <Button size="sm" variant="outline" className="col-start-2 justify-self-start max-lg:min-h-9" onClick={actions.openConnection}>
            Cambiar
          </Button>
        ) : null}
      </div>
    </Section>
  )
}

// ───────────────────────── Dispositivos

// Una llave `mcp` solo sirve para el MCP, como un agente; una `app`, como esta app.
function ScopePill({ scope }: { scope: DeviceScope }) {
  return scope === "mcp" ? (
    <Pill className="bg-muted" hint="Llave de un cliente MCP (por ejemplo Claude Code en otro computador): usa las tools del MCP como un agente y no puede hacer lo que solo hace la app.">
      solo MCP
    </Pill>
  ) : null
}

// Los dispositivos emparejados con un core en modo servidor: aprobar los que esperan y revocar los que ya no se usan.
export function DevicesSection({ publicUrl }: { publicUrl: string }) {
  const appData = useAppData()
  const query = useLiveQuery("devices", () => appData.devices(), { on: ["device.*"] })
  const [revoking, setRevoking] = useState<Device | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const approve = async (pairing: PendingPairing) => {
    setBusy(pairing.code)
    try {
      const device = await appData.approvePairing(pairing.code)
      toast.success(`${device.name} quedó emparejado`)
      query.reload()
    } catch (e) {
      toast.error(messageOf(e))
    } finally {
      setBusy(null)
    }
  }
  const revoke = async (device: Device) => {
    try {
      await appData.revokeDevice(device.id)
      toast(`${device.name} revocado: su llave ya no vale`)
      query.reload()
    } catch (e) {
      toast.error(messageOf(e))
    }
  }

  return (
    <Section
      id="devices"
      title="Dispositivos"
      description={`Este core está en modo servidor en ${publicUrl}. Cada app, navegador o cliente MCP que se conecta tiene su propia llave; aprobar una app le da el mismo poder que esta.`}
    >
      {query.data ? (
        <>
          {query.data.pending.length > 0 ? (
            <ul className="overflow-hidden rounded-lg border border-amber-500/40 bg-amber-500/5" aria-label="Esperando aprobación">
              {query.data.pending.map((p) => (
                <li key={p.code} className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 border-b px-3 py-2.5 last:border-b-0 sm:flex">
                  <Smartphone className="size-4 flex-none text-muted-foreground" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex flex-wrap items-center gap-2 font-medium">
                      {p.name} <ScopePill scope={p.scope} />
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Código <code className="font-mono">{p.code}</code>, vence a las {at(p.expiresAt)}. Apruébalo solo si lo pediste tú.
                    </span>
                  </div>
                  <Button size="sm" className="col-start-2 justify-self-start max-lg:min-h-9" disabled={busy === p.code} onClick={() => void approve(p)}>
                    Aprobar
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {query.data.devices.length === 0 ? (
            <p className="rounded-lg border border-dashed px-3 py-4 text-[13px] text-muted-foreground">
              No hay dispositivos emparejados. Desde otra app, abre Conexión al core (⇧⌘O) con esta URL y aprueba el código aquí o con sudo clanker-pair en el servidor.
            </p>
          ) : (
            <ul className="overflow-hidden rounded-lg border">
              {query.data.devices.map((d) => (
                <li key={d.id} className="flex flex-col items-start gap-2 border-b px-3 py-2.5 last:border-b-0 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{d.name}</span>
                      <ScopePill scope={d.scope} />
                      <Pill hint={d.approvedBy === "server" ? "Lo aprobó alguien en el servidor con sudo clanker-pair." : "Lo aprobó otro dispositivo ya emparejado."}>
                        {d.approvedBy === "server" ? "aprobado en el servidor" : "aprobado desde la app"}
                      </Pill>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      Emparejado el {when(d.createdAt)} · {d.lastSeenAt === null ? "nunca se conectó" : `última vez ${when(d.lastSeenAt)}`}
                    </span>
                  </div>
                  <Button size="sm" variant="ghost" className="text-destructive max-lg:min-h-9" onClick={() => setRevoking(d)}>
                    Revocar
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : query.error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {query.error}
        </p>
      ) : (
        <Skeleton className="h-16 w-full" />
      )}

      <AlertDialog open={revoking !== null} onOpenChange={(open) => !open && setRevoking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revocar {revoking?.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Su llave deja de valer al instante. Si es esta misma app, se queda sin conexión hasta que la emparejes de nuevo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Volver</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => revoking && void revoke(revoking)}>
              Revocar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  )
}
