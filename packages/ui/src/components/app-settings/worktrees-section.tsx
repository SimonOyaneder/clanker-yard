import type { Worktree, WorkspaceId } from "@clanker/api"
import { useState } from "react"
import { toast } from "sonner"
import { useAppData } from "@/app-data"
import { Pill } from "@/components/common"
import { Section } from "@/components/settings-form/settings-fields"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useLiveQuery } from "@/hooks/use-live"
import { messageOf } from "@/lib/utils"

const STATE: Record<Worktree["state"], string> = { creating: "creándose", leased: "en uso", idle: "libre", archived: "terminado" }
const PR_STATE: Record<NonNullable<Worktree["pr"]>["state"], string> = { open: "abierto", closed: "cerrado", merged: "mergeado", local: "local" }
const prOf = (w: Worktree) => (w.pr === null ? "sin PR" : `PR ${w.pr.number === null ? "local" : `#${w.pr.number}`} ${PR_STATE[w.pr.state]}`)

/** Lo que borra "Limpiar terminados": los archivados (su PR se mergeó o cerró) que no perderían trabajo. */
export const finishedWorktrees = (worktrees: Worktree[]) => worktrees.filter((w) => w.state === "archived" && w.blocked === null)

type Pending = { kind: "finished"; ids: WorkspaceId[] } | { kind: "one"; worktree: Worktree }

// Los worktrees que creó el core. Los de PRs mergeados se borran solos; aquí se limpian a mano los terminados que
// aún no vencen y los que no se van a borrar solos (sin PR, o con el PR abierto). Nunca se borra trabajo sin pushear.
export function WorktreesSection() {
  const appData = useAppData()
  const query = useLiveQuery("worktrees", () => appData.worktrees(), { on: ["lease.*", "pr.merged"] })
  const [pending, setPending] = useState<Pending | null>(null)
  const [busy, setBusy] = useState(false)

  const remove = async (ids: WorkspaceId[]) => {
    setBusy(true)
    try {
      const result = await appData.removeWorktrees(ids)
      const removed = result.filter((r) => r.outcome === "removed").length
      const kept = result.filter((r) => r.outcome === "kept")
      if (kept.length > 0) toast(`${removed === 1 ? "Se borró 1 worktree" : `Se borraron ${removed} worktrees`}; ${kept.length === 1 ? "1 se conserva" : `${kept.length} se conservan`}: ${kept[0]!.reason ?? ""}`)
      else toast.success(removed === 1 ? "Se borró 1 worktree" : `Se borraron ${removed} worktrees`)
      query.reload()
    } catch (e) {
      toast.error(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  const finished = query.data ? finishedWorktrees(query.data) : []

  return (
    <Section
      id="worktrees"
      title="Worktrees"
      description="Las copias de trabajo que crea el core para cada branch. Cuando su PR se mergea se borran solas; las de un PR cerrado sin merge, a los 7 días. Nunca se borra una en uso ni una con trabajo sin pushear."
    >
      {query.data ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[13px] text-muted-foreground">
              {query.data.length === 1 ? "1 worktree" : `${query.data.length} worktrees`}, {finished.length === 1 ? "1 terminado" : `${finished.length} terminados`} que se pueden borrar.
            </span>
            <Button size="sm" variant="outline" className="max-lg:min-h-9" disabled={finished.length === 0 || busy} onClick={() => setPending({ kind: "finished", ids: finished.map((w) => w.id) })}>
              Limpiar terminados
            </Button>
          </div>
          {query.data.length === 0 ? null : (
            <ul className="overflow-hidden rounded-lg border" aria-label="Worktrees">
              {query.data.map((w) => (
                <li key={w.id} className="flex flex-col items-start gap-2 border-b px-3 py-2.5 last:border-b-0 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium" title={w.path}>
                        {w.branch}
                      </span>
                      <Pill className="bg-muted">{STATE[w.state]}</Pill>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {w.repo} · {prOf(w)}
                      {w.blocked !== null ? ` · se conserva: ${w.blocked}` : ""}
                    </span>
                  </div>
                  <Button size="sm" variant="ghost" className="text-destructive max-lg:min-h-9" disabled={w.blocked !== null || busy} onClick={() => setPending({ kind: "one", worktree: w })}>
                    Borrar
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

      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pending?.kind === "one" ? `Borrar ${pending.worktree.branch}` : `Limpiar ${pending?.ids.length ?? 0} worktrees terminados`}</AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.kind === "one" && pending.worktree.pr?.state === "open"
                ? "Su PR sigue abierto: se borran la carpeta y la branch local, y si hace falta el core la vuelve a crear desde el remoto."
                : "Se borran la carpeta y la branch local. Todo su trabajo ya está en el remoto."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Volver</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => pending && void remove(pending.kind === "one" ? [pending.worktree.id] : pending.ids)}>
              Borrar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  )
}
