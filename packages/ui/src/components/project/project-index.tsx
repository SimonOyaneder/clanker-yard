import type { ClankerProject, Decision, Run } from "@clanker/api"
import { ChevronRight, Plus } from "lucide-react"
import { PROJECT_STATUS } from "@/components/project/status"
import { Pill } from "@/components/common"
import { Button } from "@/components/ui/button"
import { tone } from "@/lib/format"
import { parkedRuns } from "@/lib/project/project-ops"
import { barProjects } from "@/lib/projects"

interface Props {
  projects: ClankerProject[]
  runs: Run[] | undefined
  decisions: Decision[] | undefined
  onSelect: (slug: string) => void
  onCreate: () => void
}

export function ProjectIndex({ projects, runs, decisions, onSelect, onCreate }: Props) {
  const visible = barProjects(projects)
  const archived = projects.filter((project) => project.status === "archived")

  const rows = (items: ClankerProject[]) => (
    <ul className="divide-y overflow-hidden rounded-lg border bg-card">
      {items.map((project) => {
        const status = PROJECT_STATUS[project.status]
        const projectRuns = runs?.filter((run) => run.projectId === project.id) ?? []
        const running = projectRuns.filter((run) => run.parentRunId === null && (run.status === "running" || run.status === "waiting")).length
        const parked = parkedRuns(projectRuns).length
        const pending = decisions?.filter((decision) => decision.projectId === project.id).length ?? 0
        return (
          <li key={project.id}>
            <button type="button" onClick={() => onSelect(project.slug)} className="flex min-h-16 w-full items-center gap-3 px-3 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 text-sm font-medium wrap-anywhere">{project.name}</span>
                  <Pill className={status.tone} hint={status.hint}>{status.label}</Pill>
                </span>
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground empty:hidden">
                  {running > 0 && <span>{running} {running === 1 ? "corrida" : "corridas"} en curso</span>}
                  {parked > 0 && <span>{parked} {parked === 1 ? "estacionada" : "estacionadas"}</span>}
                  {pending > 0 && <Pill className={tone.amber} hint="Decisiones de este proyecto que esperan en la Bandeja.">{pending} {pending === 1 ? "decisión pendiente" : "decisiones pendientes"}</Pill>}
                  {runs && decisions && running + parked + pending === 0 && <span>Sin corridas en curso ni decisiones pendientes</span>}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="size-4 flex-none text-muted-foreground" />
            </button>
          </li>
        )
      })}
    </ul>
  )

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Proyectos</h1>
        <Button size="sm" variant="outline" className="min-h-11" onClick={onCreate}><Plus /> Nuevo proyecto</Button>
      </header>
      {visible.length > 0 && rows(visible)}
      {archived.length > 0 && (
        <details>
          <summary className="rounded-md px-3 py-3 text-sm font-medium hover:bg-accent">
            Archivados <span className="text-muted-foreground">({archived.length})</span>
          </summary>
          {rows(archived)}
        </details>
      )}
      {projects.length === 0 && (
        <p className="rounded-lg border border-dashed px-4 py-5 text-sm text-muted-foreground">
          Todavía no hay proyectos. Crea uno para organizar tus issues y seguir sus corridas.
        </p>
      )}
    </div>
  )
}
