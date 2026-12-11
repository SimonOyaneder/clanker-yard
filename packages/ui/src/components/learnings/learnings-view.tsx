import type { ClankerProject, Learning, LearningStatus, RepoId } from "@clanker/api"
import { Archive, ArrowLeft, BookCheck, Check, ChevronRight, Copy, Pencil, Plus, ScrollText, Search, SlidersHorizontal, SquareCheck, X } from "lucide-react"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { useAppData } from "@/app-data"
import { Ago, Hint, Shortcut } from "@/components/common"
import { LearningDetail, type LearningPatchInput } from "@/components/learnings/learning-detail"
import { RolesPills, scopeName, SourcePill } from "@/components/learnings/learning-parts"
import { NewLearningDialog } from "@/components/learnings/new-learning-dialog"
import { ScreenDialog } from "@/components/learnings/screen-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useLiveQuery } from "@/hooks/use-live"
import type { LearningsView as ViewState } from "@/hooks/use-learnings-view"
import { useWideLayout } from "@/hooks/use-wide-layout"
import { useAppActions } from "@/lib/app-context"
import { copy } from "@/lib/clipboard"
import { approveLabel, capsOf, rejectLabel, rolesOf, scopeFromKey, scopeKey, scopesOf, SOURCE_LABEL, SOURCES, STATUS_HINT, STATUS_LABEL, STATUSES, type TriageAction } from "@/lib/learnings"
import { undoable } from "@/lib/undoable"
import { cn } from "@/lib/utils"
import { isTypingTarget, overlayOpen } from "@/lib/keys"

const ALL = "all"
const NO_ROLE = "none"


interface Props {
  /** Todos, con lo que espera su plazo de deshacer ya aplicado. */
  learnings: Learning[]
  projects: ClankerProject[]
  view: ViewState
  /** Editar no emite evento: quien tiene la lista la relee al guardar y al deshacer. */
  onEdited: () => void
}

// La revisión de learnings (`docs/design.html#d-ui`): lista a la izquierda con casillas para triar en lote, el
// learning a la vista a la derecha. Aprobar es de la app: lo aprobado entra a los briefs sin otra revisión.
export function LearningsView({ learnings, projects, view, onEdited }: Props) {
  const appData = useAppData()
  const actions = useAppActions()
  const wide = useWideLayout()
  const search = useRef<HTMLInputElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const detail = useRef<HTMLElement>(null)
  const { items, current, selected, counts, tab } = view
  const [screening, setScreening] = useState(false)
  const [creating, setCreating] = useState(false)
  const [opened, setOpened] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const showDetail = opened && current !== null

  const returnToList = () => {
    setOpened(false)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-learning="${current?.id}"] > button[data-learning-open]`)?.focus({ preventScroll: true }))
  }

  // El nombre de cada repo con learnings: solo se piden las recetas si hay alguno con alcance de repo.
  const scopes = useMemo(() => scopesOf(learnings), [learnings])
  const repoData = useLiveQuery(`learning-repos:${scopes.repos.join(",")}`, async () => (scopes.repos.length ? await appData.repos() : []), { live: false })
  const repoNames = useMemo(() => new Map<RepoId, string>((repoData.data ?? []).map((r) => [r.repo.id, r.repo.name])), [repoData.data])
  const roles = useMemo(() => rolesOf(learnings), [learnings])
  const scopeOf = (l: Learning) => scopeName(l, projects, repoNames)
  const openRunOf = (l: Learning) => {
    const slug = projects.find((p) => p.id === l.projectId)?.slug
    return slug && l.sourceRunId ? () => actions.openRun(slug, l.sourceRunId!) : null
  }

  // J y K, X, A, R, E, ⌘A, Esc y /. Z (deshacer) vive en la app: el aviso sigue ahí aunque cambies de vista.
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.repeat || isTypingTarget(e.target)) return
    if (overlayOpen()) return
    const key = e.key.toLowerCase()
    if (e.metaKey) {
      if (key === "a" && !e.shiftKey) {
        e.preventDefault()
        view.selectAll()
      }
      return
    }
    if (e.shiftKey && key !== "/") return
    const canTriage = wide || showDetail || selected.length > 0
    if (key === "j" || key === "k") view.move(key === "j" ? 1 : -1)
    else if (key === "x" && current) view.toggle(current.id)
    else if (key === "a" && canTriage && view.targets.some((l) => capsOf(l).approve)) view.act("approve")
    else if (key === "r" && canTriage && view.targets.some((l) => capsOf(l).reject)) view.act("reject")
    else if (key === "e" && current) {
      e.preventDefault()
      setOpened(true)
      view.setEditing(true)
    } else if (key === "/") {
      e.preventDefault()
      if (showDetail && !wide) {
        setOpened(false)
        requestAnimationFrame(() => search.current?.focus())
      } else search.current?.focus()
    } else if (key === "escape" && showDetail && !wide) returnToList()
    else if (key === "escape" && selected.length) view.clearSelection()
  })
  useEffect(() => {
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // El learning a la vista se mantiene visible al moverse con J y K.
  useEffect(() => {
    if (wide) {
      document.querySelector(`[data-learning="${current?.id}"]`)?.scrollIntoView?.({ block: "nearest" })
    } else if (detail.current) {
      detail.current.scrollTop = 0
    }
  }, [current?.id, wide])
  useEffect(() => {
    if (showDetail && !wide && !detail.current?.contains(document.activeElement)) {
      back.current?.focus({ preventScroll: true })
    }
  }, [showDetail, wide])

  const save = (l: Learning) => async (patch: LearningPatchInput): Promise<string | null> => {
    const before = { text: l.text, roles: l.roles, tags: l.tags }
    // El core emite `learning.updated`, pero los datos de ejemplo no mandan eventos: la lista también se relee al guardar y al deshacer.
    const failure = await undoable(
      "Guardé los cambios del learning",
      () => appData.updateLearning({ id: l.id, ...patch }).then(onEdited),
      () => appData.updateLearning({ id: l.id, ...before }).then(onEdited),
    )
    if (!failure) view.setEditing(false)
    return failure
  }

  const bulk = selected.length > 0
  const allVisible = items.length > 0 && selected.length === items.length
  const approvable = view.targets.filter((l) => capsOf(l).approve).length
  const rejectable = view.targets.filter((l) => capsOf(l).reject).length

  const master = (
    <div className={cn("min-h-0 min-w-0 overflow-y-auto lg:contents", showDetail && "hidden")}>
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 lg:col-span-2 lg:gap-3 lg:px-4">
        <Tabs
          value={tab}
          onValueChange={(v) => {
            setOpened(false)
            view.setTab(v as LearningStatus)
          }}
          className="w-full gap-0 sm:w-auto"
        >
          <TabsList className="max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-lg:group-data-[orientation=horizontal]/tabs:h-auto">
            {STATUSES.map((status) => (
              <Hint key={status} label={STATUS_HINT[status]}>
                <TabsTrigger value={status} className="max-lg:h-11">
                  {STATUS_LABEL[status]} <span className="text-xs tabular-nums opacity-70">{counts[status]}</span>
                </TabsTrigger>
              </Hint>
            ))}
          </TabsList>
        </Tabs>
        <div className="relative min-w-36 flex-1 lg:max-w-60">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={search}
            value={view.filters.query}
            onChange={(e) => view.setFilters({ query: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation()
                if (view.filters.query) view.setFilters({ query: "" })
                else e.currentTarget.blur()
              }
            }}
            placeholder="Buscar texto o tags…"
            aria-label="Buscar learnings"
            className="h-11 w-full pl-7 lg:h-8 lg:pr-7 lg:text-[13px]"
          />
          <Shortcut keys="/" className="absolute top-1/2 right-1.5 hidden -translate-y-1/2 lg:inline-flex" />
        </div>
        <Button
          type="button"
          variant={view.filtered ? "secondary" : "outline"}
          className="h-11 lg:hidden"
          aria-expanded={filtersOpen}
          aria-controls="learning-filters"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <SlidersHorizontal /> Filtros
        </Button>
        <div id="learning-filters" className={cn("w-full flex-wrap items-center gap-2 lg:contents", filtersOpen ? "flex" : "hidden")}>
          <Select value={scopeKey(view.filters.scope)} onValueChange={(v) => view.setFilters({ scope: scopeFromKey(v) })}>
            <SelectTrigger size="sm" aria-label="Filtrar por proyecto o repo" className="min-w-0 max-w-full max-lg:data-[size=sm]:h-11">
              <SelectValue>{view.filters.scope ? undefined : "Alcance"}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos los alcances</SelectItem>
              {scopes.projects.length ? (
                <SelectGroup>
                  <SelectSeparator />
                  <SelectLabel>Proyectos</SelectLabel>
                  {scopes.projects.map((id) => (
                    <SelectItem key={id} value={`p:${id}`}>
                      {projects.find((p) => p.id === id)?.name ?? id}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ) : null}
              {scopes.repos.length ? (
                <SelectGroup>
                  <SelectSeparator />
                  <SelectLabel>Repos</SelectLabel>
                  {scopes.repos.map((id) => (
                    <SelectItem key={id} value={`r:${id}`}>
                      {repoNames.get(id) ?? id}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ) : null}
            </SelectContent>
          </Select>
          <Select value={view.filters.role === null ? ALL : view.filters.role === "" ? NO_ROLE : view.filters.role} onValueChange={(v) => view.setFilters({ role: v === ALL ? null : v === NO_ROLE ? "" : v })}>
            <SelectTrigger size="sm" aria-label="Filtrar por rol" className="min-w-0 max-w-full max-lg:data-[size=sm]:h-11">
              <SelectValue>{view.filters.role === null ? "Rol" : undefined}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos los roles</SelectItem>
              <SelectItem value={NO_ROLE}>Sin rol (valen para todos)</SelectItem>
              {roles.map((role) => (
                <SelectItem key={role} value={role}>
                  {role}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={view.filters.source ?? ALL} onValueChange={(v) => view.setFilters({ source: v === ALL ? null : (v as Learning["source"]) })}>
            <SelectTrigger size="sm" aria-label="Filtrar por origen" className="min-w-0 max-w-full max-lg:data-[size=sm]:h-11">
              <SelectValue>{view.filters.source ? undefined : "Origen"}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Todos los orígenes</SelectItem>
              {SOURCES.map((source) => (
                <SelectItem key={source} value={source}>
                  {SOURCE_LABEL[source]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {view.filtered ? (
            <Button size="sm" variant="ghost" className="max-lg:h-11" onClick={view.clearFilters}>
              Quitar filtros
            </Button>
          ) : null}
        </div>
        <Button size="sm" className="max-lg:h-11 lg:ml-auto" onClick={() => setCreating(true)}>
          <Plus /> Nuevo learning
        </Button>
        {learnings.some((l) => l.status === "proposed" && l.source === "agent") ? (
          <Hint label="Un agente revisa los propuestos por agentes con el criterio (reutilizable, no obvio, comprobado, una línea) y te muestra cuáles archivaría">
            <Button size="sm" variant="secondary" className="max-lg:h-11" onClick={() => setScreening(true)}>
              <Archive /> Filtrar con el criterio
            </Button>
          </Hint>
        ) : null}
      </div>
      {items.length === 0 ? (
        <div className="min-h-0 overflow-y-auto lg:col-span-2">
          {learnings.length === 0 ? <NothingYet /> : <Empty view={view} />}
        </div>
      ) : (
          <div className="flex min-h-0 min-w-0 flex-col lg:col-start-1 lg:row-start-2 lg:border-r">
            <div className={cn("flex min-h-10 flex-none flex-wrap items-center gap-x-2 border-b px-3 text-[13px] lg:flex-nowrap lg:gap-3 lg:px-4", bulk && "bg-muted/50")}>
              <Hint label={allVisible ? "Quitar la selección" : `Marcar los ${items.length} que se ven`} keys="⌘A">
                <Checkbox
                  aria-label={allVisible ? "Quitar la selección" : "Marcar todos los que se ven"}
                  checked={allVisible ? true : bulk ? "indeterminate" : false}
                  onCheckedChange={() => (allVisible ? view.clearSelection() : view.selectAll())}
                  className="max-lg:relative max-lg:my-3.5 max-lg:after:absolute max-lg:after:inset-y-[-14px] max-lg:after:-inset-x-1.5"
                />
              </Hint>
              {bulk ? (
                <>
                  <span className="font-medium tabular-nums">
                    {selected.length} marcado{selected.length === 1 ? "" : "s"}
                  </span>
                  <div className="flex w-full flex-wrap items-center gap-1 lg:ml-auto lg:w-auto lg:flex-nowrap lg:gap-3">
                    {approvable ? (
                      <Hint label={`${selected.length === 1 ? "Aprobar" : `Aprobar ${approvable}`}: entran a los briefs de su alcance`} keys="A">
                        <Button size="xs" className="max-lg:h-11" onClick={() => view.act("approve")}>
                          <Check /> Aprobar {approvable}
                        </Button>
                      </Hint>
                    ) : null}
                    {rejectable ? (
                      <Hint label={tab === "approved" ? "Retirar: dejan de entrar a los briefs" : "Rechazar: no entrarán a ningún brief"} keys="R">
                        <Button size="xs" variant="secondary" className="max-lg:h-11" onClick={() => view.act("reject")}>
                          <X /> {tab === "approved" ? "Retirar" : "Rechazar"} {rejectable}
                        </Button>
                      </Hint>
                    ) : null}
                    <Hint label="Quitar la selección" keys="⎋">
                      <Button size="xs" variant="ghost" className="max-lg:h-11" onClick={view.clearSelection}>
                        Limpiar
                      </Button>
                    </Hint>
                  </div>
                </>
              ) : (
                <span className="text-muted-foreground tabular-nums">
                  {items.length} {STATUS_LABEL[tab].toLowerCase()}
                  {view.filtered ? " con estos filtros" : ""}
                </span>
              )}
            </div>
            <ul aria-label={`Learnings: ${STATUS_LABEL[tab].toLowerCase()}`} data-learnings-list className="min-h-0 flex-1 divide-y lg:overflow-y-auto">
              {items.map((l) => (
                <Row
                  key={l.id}
                  learning={l}
                  scope={scopeOf(l)}
                  active={l.id === current?.id}
                  checked={selected.some((s) => s.id === l.id)}
                  groupSize={selected.length}
                  onSelect={() => {
                    if (wide || current?.id !== l.id || !view.editing) view.select(l.id)
                    setOpened(true)
                  }}
                  onToggle={(range) => view.toggle(l.id, range)}
                  onAct={(action) => {
                    const inSelection = selected.some((s) => s.id === l.id)
                    view.act(action, inSelection ? selected : [l])
                  }}
                  onEdit={() => {
                    view.select(l.id)
                    view.setEditing(true, l.id)
                    setOpened(true)
                  }}
                  onOpenRun={openRunOf(l)}
                />
              ))}
            </ul>
          </div>
      )}
    </div>
  )

  return (
    <div className="grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] lg:grid-cols-[minmax(360px,520px)_minmax(0,1fr)] lg:grid-rows-[auto_minmax(0,1fr)]">
      {master}
      <NewLearningDialog open={creating} onOpenChange={setCreating} projects={projects} learnings={learnings} onCreated={onEdited} />
      <ScreenDialog open={screening} onOpenChange={setScreening} learnings={learnings} onArchived={onEdited} />
      {current ? (
        <section ref={detail} aria-label="Detalle del learning" className={cn("min-h-0 min-w-0 overflow-y-auto lg:col-start-2 lg:row-start-2 lg:block", !showDetail && "hidden")}>
          <div className="sticky top-0 z-10 border-b bg-background px-3 lg:hidden">
            <Button ref={back} variant="ghost" className="h-11" onClick={returnToList}>
              <ArrowLeft /> Volver a Learnings
            </Button>
          </div>
          <div className="px-3 py-4 lg:px-6 lg:py-5">
            <LearningDetail
              key={current.id}
              learning={current}
              scope={scopeOf(current)}
              knownRoles={roles}
              editing={view.editing}
              onEditingChange={(on) => view.setEditing(on, current.id)}
              onApprove={() => view.act("approve", [current])}
              onReject={() => view.act("reject", [current])}
              onSave={save(current)}
              onOpenRun={openRunOf(current)}
            />
          </div>
        </section>
      ) : null}
    </div>
  )
}

function Row({
  learning,
  scope,
  active,
  checked,
  groupSize,
  onSelect,
  onToggle,
  onAct,
  onEdit,
  onOpenRun,
}: {
  learning: Learning
  scope: string
  active: boolean
  checked: boolean
  /** Cuántos hay marcados: si esta fila es uno de varios, el menú actúa sobre todos. */
  groupSize: number
  onSelect: () => void
  onToggle: (range: boolean) => void
  onAct: (action: TriageAction) => void
  onEdit: () => void
  onOpenRun: (() => void) | null
}) {
  const caps = capsOf(learning)
  const many = checked && groupSize > 1
  const suffix = many ? ` ${groupSize} marcados` : ""
  return (
    <li data-learning={learning.id} className={cn("flex items-start gap-1 px-3 lg:gap-3 lg:px-4 lg:py-2.5", active && "lg:bg-muted/60 lg:shadow-[inset_2px_0_0_var(--primary)]", checked && "bg-accent/40")}>
      <Checkbox
        aria-label={`Marcar «${learning.text.slice(0, 40)}»`}
        checked={checked}
        onClick={(e) => {
          // Shift marca el rango desde el último marcado, como en una lista de correo.
          e.preventDefault()
          onToggle(e.shiftKey)
        }}
        className="mt-0.5 max-lg:relative max-lg:my-3.5 max-lg:after:absolute max-lg:after:inset-y-[-14px] max-lg:after:-inset-x-1.5"
      />
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            data-learning-open
            aria-current={active ? "true" : undefined}
            onClick={onSelect}
            className="relative flex min-h-11 min-w-0 flex-1 flex-col gap-1.5 rounded py-3 pr-6 pl-2 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 lg:min-h-0 lg:p-0"
          >
            <span className="line-clamp-2 text-[13px] leading-snug">{learning.text}</span>
            <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <SourcePill source={learning.source} />
              <RolesPills roles={learning.roles} max={2} />
              <span className="min-w-0 truncate">{scope}</span>
              <span>·</span>
              <Ago at={learning.createdAt} className="flex-none" />
            </span>
            <ChevronRight aria-hidden className="absolute top-1/2 right-0 size-4 -translate-y-1/2 text-muted-foreground lg:hidden" />
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-64">
          {caps.approve ? (
            <ContextMenuItem onSelect={() => onAct("approve")}>
              <Check /> {approveLabel(learning)}
              {suffix}
              <ContextMenuShortcut>A</ContextMenuShortcut>
            </ContextMenuItem>
          ) : null}
          {caps.reject ? (
            <ContextMenuItem onSelect={() => onAct("reject")}>
              <X /> {rejectLabel(learning)}
              {suffix}
              <ContextMenuShortcut>R</ContextMenuShortcut>
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem onSelect={onEdit}>
            <Pencil /> Editar texto y roles…
            <ContextMenuShortcut>E</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onToggle(false)}>
            <SquareCheck /> {checked ? "Quitar de los marcados" : "Marcar"}
            <ContextMenuShortcut>X</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuSeparator />
          {onOpenRun ? (
            <ContextMenuItem onSelect={onOpenRun}>
              <ScrollText /> Abrir la corrida de origen
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem onSelect={() => copy(learning.text, "el texto del learning")}>
            <Copy /> Copiar texto
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => copy(learning.id, "el ID del learning")}>
            <Copy /> Copiar ID
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}

// Un estado vacío que dice qué hacer, no solo que no hay nada.
function Empty({ view }: { view: ViewState }) {
  const others = STATUSES.filter((s) => s !== view.tab).reduce((sum, s) => sum + view.counts[s], 0)
  if (view.filtered) {
    return (
      <EmptyBlock title="Ningún learning coincide con los filtros">
        {others > 0 ? `Con estos filtros hay ${others} en otras pestañas.` : "Prueba con otro texto, otro rol u otro origen."}
        <Button size="sm" variant="secondary" onClick={view.clearFilters}>
          Quitar filtros
        </Button>
      </EmptyBlock>
    )
  }
  if (view.tab === "proposed") {
    return (
      <EmptyBlock title="Nada por revisar">
        Los agentes proponen learnings en el reporte de cada paso, y la importación del clanker-loop los deja aquí. Ninguno entra a un brief hasta que lo apruebes.
        <Button size="sm" variant="secondary" onClick={() => view.setTab("approved")}>
          Ver los aprobados
        </Button>
      </EmptyBlock>
    )
  }
  return (
    <EmptyBlock title={`No hay learnings ${view.tab === "approved" ? "aprobados" : view.tab === "rejected" ? "rechazados" : "retirados"}`}>
      {view.tab === "approved" ? "Aprueba los que sirvan en Por revisar: entran a los briefs de su alcance desde la próxima corrida." : STATUS_HINT[view.tab]}
      <Button size="sm" variant="secondary" onClick={() => view.setTab("proposed")}>
        Ir a Por revisar
      </Button>
    </EmptyBlock>
  )
}

function NothingYet() {
  return (
    <EmptyBlock title="Todavía no hay learnings">
      Un learning es algo que un agente futuro necesita saber del proyecto. Los agentes los proponen al terminar un paso, y los del clanker-loop viejo se traen con la importación. Todos llegan aquí para que los apruebes.
      <Button size="sm" variant="secondary" onClick={() => copy("clanker import legacy --from <carpeta del loop> --dry-run", "el comando de importación")}>
        <Copy /> Copiar el comando de importación
      </Button>
    </EmptyBlock>
  )
}

function EmptyBlock({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-2 px-4 py-10 text-center lg:mt-24 lg:py-0">
      <BookCheck className="size-6 text-muted-foreground" />
      <h2 className="text-base font-semibold">{title}</h2>
      {children ? <div className="flex flex-col items-center gap-2 text-muted-foreground">{children}</div> : null}
    </div>
  )
}
