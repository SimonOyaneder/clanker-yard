import type { InboxedIssue, RepoId } from "@clanker/api"
import { useState } from "react"
import { useAppData } from "@/app-data"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useLiveQuery } from "@/hooks/use-live"
import { messageOf } from "@/lib/utils"

/** El valor del selector de repo que no pide ninguno: el core decide por labels o pregunta en la bandeja. */
const ANY_REPO = "any"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSent: (sent: InboxedIssue) => void
  /** Linear no está conectado: lleva a Conexiones (el diálogo se cierra). */
  onOpenConnections: () => void
}

export function SendToInboxDialog({ open, onOpenChange, onSent, onOpenConnections }: Props) {
  // Se monta de nuevo en cada apertura: el formulario siempre parte vacío.
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">{open ? <Form onSent={onSent} onCancel={() => onOpenChange(false)} onOpenConnections={onOpenConnections} /> : null}</DialogContent>
    </Dialog>
  )
}

function Form({ onSent, onCancel, onOpenConnections }: { onSent: (sent: InboxedIssue) => void; onCancel: () => void; onOpenConnections: () => void }) {
  const appData = useAppData()
  const [issue, setIssue] = useState("")
  const [repo, setRepo] = useState<string>(ANY_REPO)
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const repos = useLiveQuery("send-to-inbox:repos", () => appData.repos(), { live: false })

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSending(true)
    setError(null)
    try {
      onSent(await appData.sendToInbox({ issue: issue.trim(), ...(repo === ANY_REPO ? {} : { repo: repo as RepoId }) }))
    } catch (err) {
      setError(messageOf(err))
      setSending(false)
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>Mandar issue al inbox</DialogTitle>
        <DialogDescription>
          Una issue de Linear de cualquier proyecto, sin crear uno en Yard. Corre sola con el flujo del inbox cuando haya cupo, y se reclama en Linear al lanzarse.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="inbox-issue">Issue de Linear</Label>
        <Input id="inbox-issue" autoFocus className="font-mono" value={issue} onChange={(e) => setIssue(e.target.value)} placeholder="ENG-123 o https://linear.app/…" required />
        <p className="text-xs text-muted-foreground">Con la URL va al inbox de su workspace; con la key se busca en los workspaces conectados.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="inbox-repo">Repo</Label>
        <Select value={repo} onValueChange={setRepo}>
          <SelectTrigger id="inbox-repo">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY_REPO}>Sin elegir</SelectItem>
            {(repos.data ?? []).map(({ repo: r }) => (
              <SelectItem key={r.id} value={r.id}>
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">Sin elegir, corre en el repo de sus labels o en el único del inbox; si hay varios, la Bandeja te pregunta cuál.</p>
      </div>

      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
          {/Linear no está conectado|no está conectado/.test(error) ? (
            <>
              {" "}
              <button type="button" className="underline" onClick={onOpenConnections}>
                Ir a Conexiones
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="submit" disabled={sending || !issue.trim()}>
          Mandar al inbox
        </Button>
      </DialogFooter>
    </form>
  )
}
