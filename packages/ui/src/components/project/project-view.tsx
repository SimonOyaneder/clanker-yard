import type { Breaker, CachedIssue, CachedPr, ClankerProject, Decision, Lanes, QueueEntry, Run } from "@clanker/api"
import { PR_TRIGGERS } from "@/lib/live-triggers"
import { Copy, Ellipsis, ListTodo, Pause, Play } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { BreakerStrip } from "@/components/project/breaker-strip"
import { Ago, Hint, Pill, SectionTitle, StatBar } from "@/components/common"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ParkedList, QueueList } from "@/components/project/issue-lists"
import { LaneBoard } from "@/components/project/lanes"
import { LanesControl } from "@/components/project/lanes-control"
import { useRunCommands } from "@/components/run/run-commands"
import { RunStatusIcon, RunStatusPill, isLive } from "@/components/project/status"
import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Elapsed } from "@/components/elapsed"
import { useAppActions } from "@/lib/app-context"
import { copy } from "@/lib/clipboard"
import { costUsd, elapsed, tone } from "@/lib/format"
import { subjectLabeler, type SubjectLabel } from "@/lib/project/subject"
import { borrowers as borrowersOf, breakersOf, laneUsage, parkedRuns, projectPrs, spentToday } from "@/lib/project/project-ops"
import { needsTrackerProject } from "@/lib/projects"
import { defName } from "@/lib/defs"
import { useAppData } from "@/app-data"
import { useLiveQuery } from "@/hooks/use-live"

const PROJECT_STATUS = {
  active: { label: "activo", tone: tone.green, hint: "Toma issues de su cola y lanza corridas." },
  paused: { label: "pausado", tone: tone.amber, hint: "No lanza issues nuevas de la cola de desarrollo. Las corridas en curso siguen." },
  archived: { label: "archivado", tone: tone.neutral, hint: "Fuera de la barra lateral. No lanza corridas." },
} as const

/** Las pestañas del proyecto, en el orden de ⇧⌘1, ⇧⌘2 y ⇧⌘3. */
export const PROJECT_TABS = ["operation", "summary", "settings"] as const
export type ProjectTab = (typeof PROJECT_TABS)[number]

/** Los paralelismos que ofrecen el menú y ⌘K. */
export const PARALLEL_OPTIONS = [1, 2, 3, 4, 5, 6] as const

interface Props {
  project: ClankerProject
  runs: Run[]
  issues: CachedIssue[]
  /** La cola que calcula el core (`projects.queue`). */
  queue: QueueEntry[]
  /** Por qué el core no pudo calcular la cola (p. ej. el tracker sin cuenta conectada); `queue` viene vacía. */
  queueError?: string
  /** Las decisiones del proyecto; las pendientes son las que estacionan una corrida o esperan respuesta. */
  decisions: Decision[]
  /** Los cupos de los carriles de la máquina. */
  lanes: Lanes
  /** Los circuit breakers abiertos de todo el core. */
  breakers: Breaker[]
  /** Los PRs que Watch conoce. */
  prs: CachedPr[]
}

// El proyecto: su encabezado, sus pestañas y, debajo, la vista de la pestaña elegida. Las pestañas cargan sus propios
// datos, así que una que no se puede leer (la cola de un proyecto importado sin su tracker conectado) no esconde a las otras.
export function ProjectFrame({ project, tab, onTab, children }: { project: ClankerProject; tab: ProjectTab; onTab: (tab: ProjectTab) => void; children: ReactNode }) {
  const status = PROJECT_STATUS[project.status]
  const { editFlow } = useAppActions()
  const appData = useAppData()
  // El nombre del flujo, como en Flujos y en Nuevo proyecto; mientras llega (o si ya no existe), su slug.
  const flows = useLiveQuery("project-frame:flows", () => appData.defs("flow"), { live: false })
  const flow = flows.data?.find((f) => f.slug === project.defaultFlowId)
  // Sin flujo o sin perfil, el texto lleva a Ajustes a elegirlo.
  const choose = (missing: string) => (
    <button type="button" className="underline underline-offset-2" onClick={editFlow}>
      {missing}
    </button>
  )
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-semibold wrap-anywhere">{project.name}</h1>
            <Pill className={status.tone} hint={status.hint}>
              {status.label}
            </Pill>
          </div>
          <ProjectActions project={project} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5 max-lg:[&>span]:h-auto max-lg:[&>span]:max-w-full max-lg:[&>span]:wrap-anywhere max-lg:[&>span]:whitespace-normal">
          <Pill className={tone.neutral} hint={`Flujo con que corre una issue si no se pide otro${project.defaultFlowId ? ` (${project.defaultFlowId})` : ""}.`}>
            flujo: {flow ? defName(flow) : (project.defaultFlowId ?? choose("sin flujo"))}
          </Pill>
          <Pill className={tone.neutral} hint="Perfil con que corren los pasos de agente.">
            perfil: {project.defaultProfileId ?? choose("sin perfil")}
          </Pill>
          {project.kind === "inbox" ? (
            <Pill className={tone.neutral} hint={`Las issues son las que mandaste al inbox (⇧⌘N, o send_to_inbox por el MCP), de cualquier proyecto del workspace ${project.trackerAccount ?? ""} de Linear.`}>
              inbox · {project.trackerAccount}
            </Pill>
          ) : (
            <Pill className={tone.neutral} hint={project.tracker === "local" ? "Las issues salen del tracker local, para probar la app." : `Las issues salen del proyecto de Linear ${project.trackerRef}${project.trackerAccount ? ` del workspace ${project.trackerAccount}` : ""}.`}>
              {project.tracker === "local" ? "tracker local" : `Linear${project.trackerAccount ? ` · ${project.trackerAccount}` : ""}`}
            </Pill>
          )}
        </div>
      </header>

      <Tabs value={tab} onValueChange={(value) => onTab(value as ProjectTab)} className="-mt-3 gap-0">
         <TabsList variant="line" aria-label="Vistas del proyecto" className="border-b group-data-[orientation=horizontal]/tabs:h-11 max-lg:w-full lg:group-data-[orientation=horizontal]/tabs:h-8 [&_[aria-selected=true]]:text-foreground [&_[aria-selected=true]]:after:opacity-100">
          <Hint label="Qué corre, qué espera a una persona y qué viene" keys="⇧⌘1">
            <TabsTrigger value="operation">Operación</TabsTrigger>
          </Hint>
          <Hint label="Cuánto gastó el proyecto y cuántas vueltas dieron sus issues" keys="⇧⌘2">
            <TabsTrigger value="summary">Resumen</TabsTrigger>
          </Hint>
          <Hint label="Repos, filtros de la cola, convenciones, mapeo de estados y parámetros del flujo" keys="⇧⌘3">
            <TabsTrigger value="settings">Ajustes</TabsTrigger>
          </Hint>
        </TabsList>
      </Tabs>

      {children}
    </div>
  )
}

// Operación: qué corre en cada carril, qué espera a una persona, qué viene y por qué no corre.
export function ProjectView({ project, runs, issues, queue, queueError, decisions, lanes, breakers, prs }: Props) {
  const roots = runs.filter((r) => r.parentRunId === null)
  const parked = parkedRuns(roots)
  const finished = roots.filter((r) => !isLive(r.status))
  const stopped = breakersOf(project, breakers)
  // El sujeto de una corrida sobre un PR que ya se cerró (un restack, por ejemplo) no está entre los abiertos: se pide aparte.
  const appData = useAppData()
  const missing = [...new Set(runs.filter((r) => r.subject.type === "pr" && !prs.some((p) => p.id === r.subject.id)).map((r) => r.subject.id))].sort()
  const closedPrs = useLiveQuery(`subject-prs:${missing.join(",")}`, () => appData.prsByIds(missing), { on: PR_TRIGGERS })
  const subjectOf = subjectLabeler(issues, [...prs, ...(closedPrs.data ?? [])])
  const usage = laneUsage(project, roots, lanes)
  const pending = decisions.filter((d) => d.status === "pending")
  const queued = queue.filter((e) => e.state !== "blocked")
  const blocked = queue.filter((e) => e.state === "blocked")
  const spent = spentToday(runs, Date.now())
  const actions = useAppActions()
  const unpicked = needsTrackerProject(project)
  const pickTracker = { label: "Elegir el proyecto de Linear", onClick: actions.editTrackerProject }
  const sendIssue = { label: "Mandar issue", onClick: actions.openSendToInbox }

  return (
    <>
      <StatBar
        items={[
          { label: "Carril dev", value: `${usage.dev.active}/${usage.dev.capacity}`, sub: `máquina ${usage.dev.machine.active}/${usage.dev.machine.capacity}`, action: <LanesControl lanes={lanes} /> },
          {
            label: "Carril mantenimiento",
            value: project.maintenancePaused ? "En pausa" : `${usage.maintenance.active}/${usage.maintenance.capacity}`,
            sub: `máquina ${usage.maintenance.machine.active}/${usage.maintenance.machine.capacity}`,
            action: <LanesControl lanes={lanes} />,
          },
          { label: "PRs abiertos", value: String(projectPrs(prs, runs).length), sub: "que abrió el proyecto" },
          {
            label: "Decisiones pendientes",
            value: String(pending.length),
            sub: parked.length ? `${parked.length} ${parked.length === 1 ? "corrida estacionada" : "corridas estacionadas"}` : "ninguna estaciona",
            tone: pending.length ? "text-amber-700 dark:text-amber-300" : undefined,
          },
          { label: "Gasto de hoy", value: costUsd(spent), sub: project.maxCostUsd === null ? "sin tope" : `tope por corrida $${project.maxCostUsd}` },
        ]}
      />

      {unpicked ? <PickTrackerProject project={project} onPick={actions.editTrackerProject} /> : null}
      <BreakerStrip breakers={stopped} />

      {roots.length === 0 && queue.length === 0 ? (
        <EmptyProject project={project} />
      ) : (
        <LaneBoard project={project} runs={roots} usage={usage} subjectOf={subjectOf} />
      )}

      <ParkedList runs={parked} decisions={decisions} subjectOf={subjectOf} borrowers={borrowersOf(roots)} project={project} />
      {roots.length || queue.length || queueError || unpicked ? (
        <QueueList
          title="En cola"
          entries={queued}
          project={project}
          empty={unpicked ? "No hay cola hasta que elijas el proyecto de Linear." : queueError ? `No se pudo calcular la cola. ${queueError}` : emptyQueue(project)}
          emptyAction={unpicked ? pickTracker : queueError ? { label: "Ir a Conexiones", onClick: actions.goConnections } : project.kind === "inbox" ? sendIssue : undefined}
        />
      ) : null}
      <QueueList title="Bloqueadas" entries={blocked} project={project} />
      <RunGroup title="Terminadas" runs={finished} subjectOf={subjectOf} project={project} />
    </>
  )
}

// Un proyecto viejo que guardó el nombre de su proyecto de Linear en vez del id: sin elegirlo de nuevo no hay cola.
function PickTrackerProject({ project, onPick }: { project: ClankerProject; onPick: () => void }) {
  return (
    <div role="alert" className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 lg:flex">
      <ListTodo className="mt-0.5 size-4 flex-none text-amber-700 dark:text-amber-300" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">Elige de qué proyecto de Linear salen las issues</span>
        <span className="wrap-anywhere text-muted-foreground">
          Este proyecto guardó «{project.trackerRef}», que no es un proyecto de Linear (los proyectos creados antes de elegirlo de una lista guardaban el nombre). Hasta
          que lo elijas de nuevo no se leen issues ni se lanzan corridas nuevas; las que ya corren siguen.
        </span>
      </div>
      <Button size="sm" className="col-start-2 min-h-10 justify-self-start max-lg:h-auto max-lg:whitespace-normal lg:min-h-0" onClick={onPick}>
        Elegir el proyecto de Linear
      </Button>
    </div>
  )
}

/** Dice qué filtro dejó la cola vacía, para saber qué cambiar. */
function emptyQueue(project: ClankerProject): string {
  if (project.kind === "inbox") return "El inbox está vacío. Manda una issue de Linear con ⇧⌘N, o con send_to_inbox por el MCP: corre sola cuando haya cupo."
  const status = project.queueFilter.status?.join(" o ") ?? "todo"
  const labels = project.queueFilter.labels?.length ? ` con el label ${project.queueFilter.labels.join(" o ")}` : ""
  const excluded = project.queueFilter.excludeLabels ?? ["no-clanker"]
  return `0 issues en ${status}${labels} sin el label ${excluded.join(" ni ")}. Crea o mueve una issue a ${status} en ${project.tracker === "local" ? "el tracker local" : "Linear"}, o ajusta los filtros de la cola del proyecto.`
}

// El botón principal del proyecto (Pausar o Reanudar) y, en "…", el resto de lo que se hace con él.
function ProjectActions({ project }: { project: ClankerProject }) {
  const actions = useAppActions()
  const commands = useRunCommands()
  // Una acción que lleva a otra vista deja el foco allá: el menú no se lo devuelve a su botón al cerrarse.
  const leaving = useRef(false)
  if (project.status === "archived") return null
  const pausing = project.status === "active"
  const developmentLabel = pausing ? "Pausar desarrollo" : "Reanudar desarrollo"
  const maintenanceLabel = project.maintenancePaused ? "Reanudar mantenimiento" : "Pausar mantenimiento"
  const DevelopmentIcon = pausing ? Pause : Play
  const MaintenanceIcon = project.maintenancePaused ? Play : Pause
  const toggleDevelopment = () => (pausing ? commands.pauseProject(project) : commands.resumeProject(project))
  const toggleMaintenance = () => void actions.toggleMaintenance(project)
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <Hint label={pausing ? "Deja de lanzar issues de este proyecto. Lo que ya corre, y los demás proyectos, siguen" : "Vuelve a lanzar las issues de la cola"} keys="⇧⌘Y">
        <Button size="sm" variant={pausing ? "outline" : "default"} className="max-lg:hidden" onClick={toggleDevelopment}>
          <DevelopmentIcon />
          {developmentLabel}
        </Button>
      </Hint>
      <Hint label={project.maintenancePaused ? "Vuelve a admitir las corridas de mantenimiento de este proyecto" : "Las nuevas corridas de mantenimiento de este proyecto esperan en cola. Las que ya empezaron siguen"} keys="⇧⌘U">
        <Button size="sm" variant={project.maintenancePaused ? "default" : "outline"} className="max-lg:hidden" onClick={toggleMaintenance}>
          <MaintenanceIcon />
          {maintenanceLabel}
        </Button>
      </Hint>
      <DropdownMenu>
        <Hint label="Más acciones del proyecto">
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" className="max-lg:size-11" aria-label="Más acciones del proyecto">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
        </Hint>
        <DropdownMenuContent align="end" className="w-56" onCloseAutoFocus={(e) => {
            if (!leaving.current) return
            leaving.current = false
            e.preventDefault()
          }}
        >
          <DropdownMenuItem className="min-h-11 lg:hidden" onSelect={toggleDevelopment}>
            <DevelopmentIcon /> {developmentLabel}
          </DropdownMenuItem>
          <DropdownMenuItem className="min-h-11 lg:hidden" onSelect={toggleMaintenance}>
            <MaintenanceIcon /> {maintenanceLabel}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              leaving.current = true
              actions.editQueueFilters()
            }}
          >
            Filtros de la cola
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Cambiar paralelismo</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={String(project.parallel)} onValueChange={(value) => void actions.setParallel(project, Number(value))}>
                {PARALLEL_OPTIONS.map((n) => (
                  <DropdownMenuRadioItem key={n} value={String(n)}>
                    {n} {n === 1 ? "corrida" : "corridas"} a la vez
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function EmptyProject({ project }: { project: ClankerProject }) {
  const actions = useAppActions()
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-2 py-10 text-center">
      <h2 className="text-base font-semibold">Todavía no hay corridas</h2>
      <p className="text-muted-foreground">
        {project.tracker === "local"
          ? "Una corrida lanza el flujo del proyecto sobre una issue. Las issues del tracker local se crean por la API; cuando haya, aparecen en la cola y se corren desde acá."
          : `Una corrida lanza el flujo del proyecto sobre una issue. ${emptyQueue(project)}`}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" size="sm" onClick={actions.refresh}>
          Actualizar
        </Button>
        {project.kind === "inbox" ? (
          <Button size="sm" onClick={actions.openSendToInbox}>
            Mandar issue
          </Button>
        ) : project.tracker === "local" ? null : (
          <Button variant="outline" size="sm" onClick={actions.editQueueFilters}>
            Editar filtros
          </Button>
        )}
      </div>
    </div>
  )
}

/** Cuántas terminadas se dibujan de entrada: con el historial importado son cientos de filas con su menú y sus tooltips. */
const FINISHED_PAGE = 50

function RunGroup({ title, runs, subjectOf, project }: { title: string; runs: Run[]; subjectOf: (run: Run) => SubjectLabel; project: ClankerProject }) {
  const [shown, setShown] = useState(FINISHED_PAGE)
  if (!runs.length) return null
  const rest = runs.length - shown
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle count={runs.length}>{title}</SectionTitle>
      <ul className="overflow-hidden rounded-lg border bg-card">
        {runs.slice(0, shown).map((run) => (
          <RunRow key={run.id} run={run} subject={subjectOf(run)} project={project} />
        ))}
      </ul>
      {rest > 0 ? (
        <Button variant="ghost" size="sm" className="self-start text-xs text-muted-foreground" onClick={() => setShown((n) => n + FINISHED_PAGE)}>
          Ver {Math.min(rest, FINISHED_PAGE)} más de {rest}
        </Button>
      ) : null}
    </section>
  )
}

function RunRow({ run, subject, project }: { run: Run; subject: SubjectLabel; project: ClankerProject }) {
  const actions = useAppActions()
  const open = () => actions.openRun(project.slug, run.id)
  return (
    <li className="border-b last:border-b-0">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button" onClick={open} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-accent/60 lg:h-9 lg:flex-nowrap lg:py-0">
            <RunStatusIcon run={run} />
            <span className="w-20 flex-none truncate font-mono text-xs text-muted-foreground">{subject.key}</span>
            <span className="min-w-0 basis-full wrap-anywhere max-lg:order-first lg:flex-1 lg:truncate">{subject.title}</span>
            <Pill className={`${tone.neutral} max-lg:h-auto max-lg:max-w-full max-lg:wrap-anywhere max-lg:whitespace-normal`} hint={`Flujo ${run.flow.slug}, versión ${run.flow.version}. La corrida sigue con esa versión aunque el flujo cambie.`}>
              {run.flow.slug} v{run.flow.version}
            </Pill>
            <RunStatusPill run={run} />
            <span className="flex-none text-right text-xs text-muted-foreground tabular-nums lg:w-20">{run.endedAt === null ? <Elapsed since={run.startedAt} /> : elapsed(run.endedAt - run.startedAt)}</span>
            <span className="flex-none text-right text-xs tabular-nums lg:w-16">{costUsd(run.costMicros)}</span>
            <Ago at={run.startedAt} className="flex-none text-right text-xs text-muted-foreground lg:w-20" />
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52">
          <ContextMenuItem onSelect={open}>Ver corrida</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => copy(run.id, "el ID de la corrida")}>
            <Copy /> Copiar ID de la corrida
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}
