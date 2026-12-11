import type { Repo } from "@clanker/api"
import { Copy, Ellipsis, FlaskConical, FolderGit2, FolderOpen, Loader2, Plus } from "lucide-react"
import { type FormEvent, useState } from "react"
import { toast } from "sonner"
import { useAppData, type RepoRow } from "@/app-data"
import { Ago, Hint, Pill, SectionTitle } from "@/components/common"
import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useHost } from "@/host"
import { copy } from "@/lib/clipboard"
import { tone } from "@/lib/format"
import { looksLikeGitHubRepo } from "@/lib/repo-path"
import { messageOf } from "@/lib/utils"

const RECIPE = {
  found: { label: "encontrada", tone: tone.green, hint: "El repo tiene .clanker/recipe.json y es válida." },
  missing: {
    label: "falta",
    tone: tone.neutral,
    hint: "El repo no tiene .clanker/recipe.json. Las corridas igual trabajan, pero sin instalar dependencias ni correr tests y lint: créala (ver Receta del repo en el README) y vuelve a abrir Conexiones.",
  },
} as const

interface Props {
  rows: RepoRow[]
  onTest: (repo: Repo) => void
  onAdded: () => void
}

// Los repos registrados con su receta (`.clanker/recipe.json`) y cómo salió su última prueba.
export function ReposTable({ rows, onTest, onAdded }: Props) {
  const host = useHost()
  const appData = useAppData()
  // El diálogo de texto solo abre si no hay selector nativo, si el registro falló o si se pide escribir la ruta.
  const [dialog, setDialog] = useState<{ path: string; error: string | null } | null>(null)

  // `true` si registró el repo; si no, deja el error en el diálogo para escribir otra ruta o elegir otra carpeta.
  const register = async (raw: string): Promise<boolean> => {
    const path = raw.trim()
    try {
      const repo = await appData.addRepo(path)
      setDialog(null)
      onAdded()
      toast.success(`Registré ${repo.name}`)
      return true
    } catch (err) {
      const message = messageOf(err)
      setDialog({
        path,
        error: looksLikeGitHubRepo(path) ? `"${path}" parece el repo de GitHub, pero acá se pide la carpeta local donde tienes clonado el repo (el checkout). ${message}` : message,
      })
      return false
    }
  }

  // Con selector nativo (el Finder en macOS) elegir la carpeta ya registra el repo, sin diálogo de por medio.
  const pickAndRegister = async () => {
    const picked = await host.pickDirectory?.()
    if (picked) await register(picked)
  }
  const typePath = () => setDialog({ path: "", error: null })
  const add = () => (host.pickDirectory ? void pickAndRegister() : typePath())

  return (
    <section aria-label="Repos" className="@container flex min-w-0 flex-col gap-2">
      <SectionTitle
        count={rows.length}
        aside={
          <span className="flex flex-wrap items-center justify-end gap-1 sm:gap-2 *:max-lg:min-h-9">
            {host.pickDirectory ? (
              <Button size="xs" variant="link" onClick={typePath}>
                Escribir la ruta
              </Button>
            ) : null}
            <Button size="xs" variant="outline" onClick={add}>
              <Plus /> Agregar repo
            </Button>
          </span>
        }
      >
        Repos y recetas
      </SectionTitle>
      {rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-6 py-8 text-center">
          <FolderGit2 className="size-5 text-muted-foreground" />
          <p className="max-w-sm text-[13px] text-muted-foreground">Todavía no hay repos registrados. Las corridas trabajan sobre un repo: agrega la carpeta donde lo tienes clonado. Si trae una receta (.clanker/recipe.json, cómo instalarlo y qué checks correr), el core la lee.</p>
          <Button size="sm" onClick={add}>
            <Plus /> Agregar repo
          </Button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <Table role="table" className="text-[13px] @max-xl:block">
            <TableHeader role="rowgroup" className="@max-xl:sr-only">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-8 pl-4">Repo</TableHead>
                <TableHead className="h-8">Receta</TableHead>
                <TableHead className="h-8">Última prueba</TableHead>
                <TableHead className="h-8 pr-4 text-right">
                  <span className="sr-only">Acciones</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody role="rowgroup" className="@max-xl:block">
              {rows.map((row) => (
                <ContextMenu key={row.repo.id}>
                  <ContextMenuTrigger asChild>
                    <TableRow role="row" className="h-12 @max-xl:grid @max-xl:h-auto @max-xl:grid-cols-2 @max-xl:gap-2 @max-xl:p-3">
                      <TableCell role="cell" className="pl-4 @max-xl:col-span-2 @max-xl:p-0 @max-xl:whitespace-normal">
                        <div className="flex min-w-0 flex-col">
                          <span className="font-medium @max-xl:[overflow-wrap:anywhere]">{row.repo.name}</span>
                          <span className="font-mono text-[11.5px] text-muted-foreground @max-xl:[overflow-wrap:anywhere] @xl:max-w-48 @xl:truncate @3xl:max-w-[420px]" title={row.repo.path}>
                            {row.repo.path}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell role="cell" className="min-w-0 @max-xl:p-0 @max-xl:align-top">
                        <span aria-hidden className="mb-1 block text-xs text-muted-foreground @xl:hidden">Receta</span>
                        {row.recipe.status === "invalid" ? (
                          <>
                            <Pill className={tone.red} hint={`La receta no es válida: ${row.recipe.message}`}>
                              inválida
                            </Pill>
                            <details className="mt-1 text-xs whitespace-normal wrap-anywhere @xl:hidden">
                              <summary className="min-h-6 cursor-pointer" aria-label={`Ver error de receta de ${row.repo.name}`}>Ver error</summary>
                              <p className="text-destructive">{row.recipe.message}</p>
                            </details>
                          </>
                        ) : (
                          <Pill className={RECIPE[row.recipe.status].tone} hint={RECIPE[row.recipe.status].hint}>
                            {RECIPE[row.recipe.status].label}
                          </Pill>
                        )}
                      </TableCell>
                      <TableCell role="cell" className="@max-xl:p-0">
                        <span aria-hidden className="mb-1 block text-xs text-muted-foreground @xl:hidden">Última prueba</span>
                        {row.lastTest ? (
                          <span className="flex flex-wrap items-center gap-1 @xl:gap-2">
                            <Pill className={row.lastTest.ok ? tone.green : tone.red} hint={row.lastTest.ok ? "La receta corrió completa." : "Un comando de la receta falló."}>
                              {row.lastTest.ok ? "ok" : "falló"}
                            </Pill>
                            <Ago at={row.lastTest.at} className="text-xs text-muted-foreground" />
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">sin pruebas</span>
                        )}
                      </TableCell>
                      <TableCell role="cell" className="pr-4 text-right @max-xl:col-span-2 @max-xl:flex @max-xl:items-center @max-xl:justify-between @max-xl:gap-2 @max-xl:p-0">
                        <Hint label={row.recipe.status === "found" ? "Corre la receta en un worktree desechable" : "Sin una receta válida no hay nada que probar"} side="left">
                          <span className="inline-flex">
                            <Button size="xs" variant="outline" className="max-lg:min-h-9" disabled={row.recipe.status !== "found"} onClick={() => onTest(row.repo)}>
                              <FlaskConical /> Probar receta
                            </Button>
                          </span>
                        </Hint>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="icon-sm" variant="ghost" className="size-9 @xl:hidden @xl:pointer-coarse:ml-2 @xl:pointer-coarse:inline-flex" aria-label={`Más acciones de ${row.repo.name}`}>
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {host.openInEditor ? (
                              <DropdownMenuItem onSelect={() => host.openInEditor?.(row.repo.path)}>
                                <FolderGit2 /> Abrir en el editor
                              </DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem onSelect={() => copy(row.repo.path, "la ruta del repo")}>
                              <Copy /> Copiar ruta
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-52">
                    <ContextMenuItem disabled={row.recipe.status !== "found"} onSelect={() => onTest(row.repo)}>
                      <FlaskConical /> Probar receta
                    </ContextMenuItem>
                    {host.openInEditor ? (
                      <ContextMenuItem onSelect={() => host.openInEditor?.(row.repo.path)}>
                        <FolderGit2 /> Abrir en el editor
                      </ContextMenuItem>
                    ) : null}
                    <ContextMenuItem onSelect={() => copy(row.repo.path, "la ruta del repo")}>
                      <Copy /> Copiar ruta
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <AddRepoDialog
        state={dialog}
        onClose={() => setDialog(null)}
        onRegister={register}
        onPick={host.pickDirectory ? () => void pickAndRegister() : undefined}
      />
    </section>
  )
}

interface DialogProps {
  state: { path: string; error: string | null } | null
  onClose: () => void
  onRegister: (path: string) => Promise<boolean>
  // Falta donde el host no tiene selector de carpetas.
  onPick?: () => void
}

// La alternativa a elegir la carpeta: escribir la ruta (única forma sin selector nativo) y el error de un registro fallido.
function AddRepoDialog({ state, onClose, onRegister, onPick }: DialogProps) {
  const [path, setPath] = useState("")
  const [busy, setBusy] = useState(false)
  const [seen, setSeen] = useState(state)
  // Cada estado nuevo del padre (otro error, otra carpeta) reinicia el campo.
  if (state !== seen) {
    setSeen(state)
    if (state) setPath(state.path)
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    await onRegister(path)
    setBusy(false)
  }

  return (
    <Dialog open={state !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="wrap-anywhere sm:max-w-md">
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Agregar repo</DialogTitle>
            <DialogDescription>La carpeta de tu computador donde tienes clonado el repo, no el repo de GitHub. Por ejemplo /Users/&lt;tú&gt;/code/mi-repo. El nombre, la branch por defecto y el remoto de GitHub salen de él.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="repo-path">Ruta del repo</Label>
            <Input id="repo-path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/Users/<tú>/code/mi-repo" spellCheck={false} className="font-mono" aria-invalid={state?.error != null} />
            {state?.error ? (
              <p role="alert" className="text-xs text-destructive">
                {state.error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            {onPick ? (
              <Button type="button" variant="outline" onClick={onPick}>
                <FolderOpen /> Elegir otra carpeta…
              </Button>
            ) : null}
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={!path.trim() || busy}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              Agregar
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
