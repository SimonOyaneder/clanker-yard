import type { CachedIssue, RunDetail, Step } from "@clanker/api"
import { Copy, Ellipsis, GitBranch, GitMerge, ListTree, Network, Octagon, Pause, Play, RotateCcw, Square } from "lucide-react"
import { IssueLink } from "@/components/project/issue-link"
import { PrLink } from "@/components/prs/pr-link"
import { type OpenPr, titleOf } from "@/lib/prs/prs"
import { useCallback, useLayoutEffect, useMemo, useRef } from "react"
import { Hint, Pill, SectionTitle, StatBar } from "@/components/common"
import { useWideLayout } from "@/hooks/use-wide-layout"
import { useRunCommands } from "@/components/run/run-commands"
import { RunGraph } from "@/components/run/run-graph"
import { ParkedCallout } from "@/components/run/run-decisions"
import { RunNotes } from "@/components/run/run-notes"
import { RunStatusPill, isLive, stepLook } from "@/components/project/status"
import { type AttemptProps, StepPanel, type StepTab, useCopySessionId } from "@/components/run/step-panel"
import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuShortcut, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Elapsed } from "@/components/elapsed"
import { copy } from "@/lib/clipboard"
import { absolute, compactCount, costUsd, elapsed, tone } from "@/lib/format"
import { readPref, writePref } from "@/lib/prefs"
import { currentRound, type GraphNodeKind, shapeOf } from "@/lib/run-graph"
import { RUN_KEYS, type RunCaps, runCaps } from "@/lib/project/run-commands"
import { cn } from "@/lib/utils"

const OUTCOME = { done: "terminó el flujo", blocked: "terminó sin completar la issue", failed: "un paso falló sin salida" } as const

export type RunTab = "graph" | "timeline"

interface RunViewProps extends AttemptProps {
  run: RunDetail
  pr?: OpenPr | undefined
  issue: CachedIssue | undefined
  tab: RunTab
  onTabChange: (tab: RunTab) => void
  /** El nodo cuyo panel está abierto; `null` si ninguno. */
  node: string | null
  onNodeChange: (nodeId: string | null) => void
  stepTab: StepTab
  onStepTab: (tab: StepTab) => void
}

// Ancho que ocupa el panel del paso, en % de la vista; el último que dejó el usuario.
const PANEL_SIZE_PREF = "stepPanelSize"

// Una corrida de una issue: el grafo del flujo que corre, con dónde va y cuánto costó cada paso, y la
// línea de tiempo de sus pasos en el orden en que se crearon. A la derecha, redimensionable, el panel del
// paso elegido: qué recibió y qué dijo el agente, o qué comando corrió la acción.
export function RunView({ run, issue, pr, tab, onTabChange, node, onNodeChange, stepTab, onStepTab, ...attemptProps }: RunViewProps) {
  const failure = run.status === "failed" ? run.steps.findLast((s) => s.status === "failed" && s.error) : undefined
  const shape = useMemo(() => shapeOf(run.flowDef, run.steps), [run.flowDef, run.steps])
  const copySessionId = useCopySessionId()
  const caps = useMemo(() => runCaps(run, shape), [run, shape])
  const open = shape.nodes.find((n) => n.id === node && n.kind !== "end")
  const wide = useWideLayout()
  const view = useRef<HTMLDivElement>(null)
  const previousScroll = useRef<{ viewport: HTMLElement; top: number } | null>(null)
  useLayoutEffect(() => {
    if (open || !previousScroll.current) return
    const { viewport, top } = previousScroll.current
    viewport.scrollTop = top
    previousScroll.current = null
  }, [open])
  const openStep = useCallback((nodeId: string) => {
    if (!wide) {
      const viewport = view.current?.closest<HTMLElement>("[role='dialog'], main")
      if (viewport) previousScroll.current = { viewport, top: viewport.scrollTop }
    }
    onNodeChange(nodeId)
  }, [wide, onNodeChange])
  const round = currentRound(shape, run)
  const inputTokens = run.usage.input + run.usage.cacheRead + run.usage.cacheWrite
  const cacheHit = inputTokens > 0 ? Math.round((run.usage.cacheRead / inputTokens) * 100) : null

  const stepPanel = open ? <StepPanel key={open.id} run={run} shape={shape} node={open} tab={stepTab} onTab={onStepTab} onClose={() => onNodeChange(null)} {...attemptProps} /> : null
  const mainPanel = (
    <Tabs value={tab} onValueChange={(value) => onTabChange(value as RunTab)} className="h-full min-h-0 min-w-0 gap-3">
      <TabsList>
        <Hint label="El flujo de la corrida como grafo" keys="G" side="bottom">
          <TabsTrigger value="graph">
            <Network /> Grafo
          </TabsTrigger>
        </Hint>
        <Hint label="Los pasos en el orden en que corrieron" keys="L" side="bottom">
          <TabsTrigger value="timeline">
            <ListTree /> Línea de tiempo
          </TabsTrigger>
        </Hint>
      </TabsList>
      <TabsContent value="graph" className="min-h-0">
        <RunGraph run={run} shape={shape} selected={open?.id ?? null} onSelect={openStep} onCopySessionId={copySessionId} />
      </TabsContent>
      <TabsContent value="timeline" className="min-h-0 overflow-y-auto">
        <section className="flex flex-col gap-2">
          <SectionTitle count={run.steps.length}>Línea de tiempo</SectionTitle>
          {run.steps.length === 0 ? (
            <p className="text-muted-foreground">{isLive(run.status) ? "Todavía no parte ningún paso." : "La corrida terminó sin ejecutar pasos."}</p>
          ) : (
            <ol className="overflow-hidden rounded-lg border bg-card">
              {run.steps.map((step) => (
                <StepRow key={step.id} step={step} selected={step.nodeId === open?.id} kind={shape.nodes.find((n) => n.id === step.nodeId)?.kind} onOpen={() => openStep(step.nodeId)} onCopySessionId={() => copySessionId(step.id)} />
              ))}
            </ol>
          )}
        </section>
      </TabsContent>
    </Tabs>
  )

  if (!wide && stepPanel) {
    return <div className="h-full min-h-0 min-w-0 wrap-anywhere">{stepPanel}</div>
  }

  return (
    <div ref={view} className="flex min-w-0 flex-col gap-5 wrap-anywhere">
      <header className="flex flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          {issue ? <IssueLink issue={issue} /> : !pr ? <span className="font-mono text-xs text-muted-foreground">{run.subject.id}</span> : null}
          {pr ? <PrLink pr={pr} /> : null}
          <RunStatusPill run={run} />
          {run.outcome ? <span className="text-xs text-muted-foreground">{OUTCOME[run.outcome as keyof typeof OUTCOME] ?? run.outcome}</span> : null}
          <RunActions run={run} caps={caps} />
        </div>
        <h1 className="text-lg font-semibold">{issue?.title ?? (pr ? titleOf(pr) : run.subject.type === "pr" ? "Corrida de PR" : "Issue fuera del caché")}</h1>
        <div className="flex flex-wrap items-center gap-1.5 max-lg:[&_[data-slot=tooltip-trigger]]:h-auto max-lg:[&_[data-slot=tooltip-trigger]]:min-h-5 max-lg:[&_[data-slot=tooltip-trigger]]:max-w-full max-lg:[&_[data-slot=tooltip-trigger]]:whitespace-normal max-lg:[&_svg]:shrink-0">
          <Pill className={tone.neutral} hint="Carril en que corre: dev toma issues nuevas, mantenimiento atiende PRs ya abiertos.">
            carril {run.lane === "dev" ? "dev" : "mantenimiento"}
          </Pill>
          {run.workspace ? (
            <>
              <Pill className={tone.neutral} hint="Repo cuyo worktree usa la corrida.">
                {run.workspace.repo}
              </Pill>
              <Pill className={cn(tone.neutral, "font-mono")} hint="Branch del worktree de la corrida.">
                <GitBranch className="size-3" />
                {run.workspace.branch}
              </Pill>
              <Pill className={cn(tone.neutral, "font-mono")} hint="Branch base: sobre ella se abre el PR y con ella se sincroniza.">
                <GitMerge className="size-3" />
                {run.workspace.base}
              </Pill>
            </>
          ) : null}
          <Pill className={tone.neutral} hint="Flujo de la corrida. Sigue con esta versión aunque el flujo cambie.">
            {run.flow.slug}@{run.flow.version}
          </Pill>
          {run.status === "parked" && run.parkReason ? (
            <Pill className={tone.amber} hint="Por qué espera a una persona. No ocupa cupo de su carril.">
              {run.parkReason}
            </Pill>
          ) : null}
        </div>
      </header>

      <ParkedCallout run={run} />

      <RunNotes run={run} />

      {failure ? (
        <div role="alert" className={cn("rounded-lg px-3 py-2 text-[13px]", tone.red)}>
          <span className="font-medium">{failure.nodeId} falló.</span> {failure.error}
        </div>
      ) : null}

      <div className="max-lg:[&>section]:grid-cols-2 max-lg:[&_section>div:nth-child(odd)]:border-l-0 max-lg:[&_section>div:nth-child(n+3)]:border-t max-lg:[&_section>div>span]:whitespace-normal">
        <StatBar
          items={[
            { label: "Tiempo", value: run.endedAt ? elapsed(run.endedAt - run.startedAt) : <Elapsed since={run.startedAt} />, sub: run.endedAt ? "terminó" : "en curso" },
            { label: "Costo", value: costUsd(run.costMicros) },
            { label: "Tokens", value: compactCount(run.usage.input + run.usage.output + run.usage.cacheRead + run.usage.cacheWrite), sub: `${compactCount(run.usage.output)} de salida` },
            { label: "Caché", value: cacheHit === null ? "—" : `${cacheHit}%`, sub: "de la entrada leída de caché" },
            {
              label: round ? `Ronda ${round.name}` : "Ronda",
              value: round ? `${round.round}${round.max === null ? "" : `/${round.max}`}` : "—",
              sub: round ? "vuelta en que va" : "sin vueltas",
            },
          ]}
        />
      </div>

      <div className={cn("min-w-0 lg:h-[clamp(520px,78vh,900px)]", tab === "graph" && "h-[max(26rem,75dvh)]")}>
        {!wide ? mainPanel : (
          <ResizablePanelGroup
            orientation="horizontal"
            onLayoutChanged={(layout) => {
              if (layout.step !== undefined) writePref(PANEL_SIZE_PREF, Math.round(layout.step))
            }}
          >
            <ResizablePanel id="main" minSize="30%" className={cn(open && "pr-3")}>
              {mainPanel}
            </ResizablePanel>
            {stepPanel ? (
              <>
                <ResizableHandle withHandle />
                <ResizablePanel id="step" defaultSize={`${readPref(PANEL_SIZE_PREF, 40)}%`} minSize="28%" maxSize="70%" className="pl-3">
                  {stepPanel}
                </ResizablePanel>
              </>
            ) : null}
          </ResizablePanelGroup>
        )}
      </div>
    </div>
  )
}

// Los botones de la corrida: lo que se puede pedir según su estado. Cancelar va en "…" porque no se deshace.
function RunActions({ run, caps }: { run: RunDetail; caps: RunCaps }) {
  const commands = useRunCommands()
  const { failedStep } = caps
  return (
    <div className="flex basis-full flex-wrap items-center gap-1.5 empty:hidden [@media(pointer:coarse)]:[&_button]:min-h-10 lg:ml-auto lg:basis-auto">
      {failedStep ? (
        <Hint label={`Vuelve a correr ${failedStep.nodeId} con una sesión nueva y sigue el flujo desde ahí`} keys={RUN_KEYS.retry}>
          <Button size="sm" onClick={() => commands.retry(failedStep.id, failedStep.nodeId)}>
            <RotateCcw /> Reintentar paso
          </Button>
        </Hint>
      ) : null}
      {caps.resume ? (
        <Hint label="Vuelve a despachar los pasos de la corrida; el agente interrumpido sigue su sesión" keys={RUN_KEYS.pauseResume}>
          <Button size="sm" onClick={() => commands.resume(run.id)}>
            <Play /> Retomar
          </Button>
        </Hint>
      ) : null}
      {caps.pause ? (
        <Hint label="No despacha pasos nuevos; el agente en curso termina lo suyo. Sigue ocupando su cupo" keys={RUN_KEYS.pauseResume}>
          <Button size="sm" variant="outline" onClick={() => commands.pause(run.id)}>
            <Pause /> Pausar
          </Button>
        </Hint>
      ) : null}
      {caps.interrupt ? (
        <Hint label="Detiene al agente en curso con su sesión guardada y pausa la corrida" keys="⌘.">
          <Button size="sm" variant="outline" onClick={() => commands.interrupt(run.id)}>
            <Square /> Interrumpir
          </Button>
        </Hint>
      ) : null}
      {caps.cancel ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="Más acciones de la corrida">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem variant="destructive" onSelect={() => commands.cancel(run.id)}>
              <Octagon /> Cancelar corrida
              <DropdownMenuShortcut>⇧⌘⌫</DropdownMenuShortcut>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  )
}

function StepRow({ step, selected, kind, onOpen, onCopySessionId }: { step: Step; selected: boolean; kind: GraphNodeKind | undefined; onOpen: () => void; onCopySessionId: () => void }) {
  const look = stepLook(step.status)
  return (
    <li className="border-b last:border-b-0">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            aria-label={`Abrir el panel de ${step.nodeId}`}
            aria-pressed={selected}
            onClick={onOpen}
            onKeyDown={(e) => {
              if (e.key === "Enter") onOpen()
            }}
            className={cn("flex cursor-pointer flex-col gap-1 px-3 py-2 outline-none hover:bg-muted/50 focus-visible:bg-muted/50", selected && "bg-muted/60")}
          >
            <div className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 lg:flex-nowrap">
              <look.Icon aria-label={look.label} className={cn("size-3.5 flex-none", look.iconClass, look.pulse && "animate-blink")} />
              <span className="min-w-0 flex-1 font-mono text-[12.5px] wrap-anywhere max-lg:basis-[calc(100%-2rem)] lg:truncate">{step.nodeId}</span>
              {step.visit > 1 ? (
                <Pill className={tone.neutral} hint={`El flujo volvió a este nodo: es su visita número ${step.visit}.`}>
                  visita {step.visit}
                </Pill>
              ) : null}
              {step.round > 0 ? (
                <Pill className={tone.neutral} hint="Ronda de la vuelta en que corrió este paso.">
                  ronda {step.round}
                </Pill>
              ) : null}
              {step.attempt > 1 ? (
                <Pill className={tone.amber} hint={`El paso se reintentó tras un error: es su intento número ${step.attempt}.`}>
                  intento {step.attempt}
                </Pill>
              ) : null}
              {step.outcome ? (
                <Pill className={tone.sky} hint="Resultado del paso: decide qué arista del flujo sigue.">
                  {step.outcome}
                </Pill>
              ) : (
                <Pill className={look.tone} hint={look.hint}>
                  {look.label}
                </Pill>
              )}
              <span className="flex-none text-xs text-muted-foreground tabular-nums empty:hidden lg:w-14 lg:text-right lg:empty:inline">
                {step.startedAt === null ? "" : step.endedAt === null ? <Elapsed since={step.startedAt} /> : elapsed(step.endedAt - step.startedAt)}
              </span>
              <span className="flex-none text-xs tabular-nums empty:hidden lg:w-16 lg:text-right lg:empty:inline">{step.costMicros ? costUsd(step.costMicros) : ""}</span>
            </div>
            {step.error ? <p className="pl-[26px] text-xs text-red-700 dark:text-red-300">{step.error}</p> : null}
            {step.notBefore ? <p className="pl-[26px] text-xs text-muted-foreground">Reintenta {absolute(step.notBefore)}</p> : null}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52">
          <ContextMenuItem onSelect={onOpen}>
            {kind === "agent" ? "Ver transcript" : "Ver el paso"}
            <ContextMenuShortcut>⏎</ContextMenuShortcut>
          </ContextMenuItem>
          {kind === "agent" ? <ContextMenuItem onSelect={onCopySessionId}>Copiar sessionId</ContextMenuItem> : null}
          <ContextMenuItem onSelect={() => copy(step.id, "el ID del paso")}>
            <Copy /> Copiar ID del paso
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}
