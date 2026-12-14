import type { ClankerProject, DefRecord, DefWriteKind } from "@clanker/api"
import { DEF_TRIGGERS } from "@/lib/live-triggers"
import { ArrowLeft, ChevronRight, Plus } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { LibraryRoute } from "@/lib/route"
import { useAppData } from "@/app-data"
import { DefDetail } from "@/components/flows/def-detail"
import { RowPills, UsedBy } from "@/components/flows/flow-parts"
import { NewProfileDialog } from "@/components/flows/new-profile-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useLiveQuery } from "@/hooks/use-live"
import { useWideLayout } from "@/hooks/use-wide-layout"
import { KIND_LABEL, libraryRows, nameOf, type LibraryRow } from "@/lib/flows/defs-library"
import { cn } from "@/lib/utils"

const KINDS: readonly DefWriteKind[] = ["flow", "role", "profile"]

const INTRO: Record<DefWriteKind, string> = {
  flow: "Un flujo es la receta con que trabaja una corrida: sus pasos y qué pasa después de cada uno.",
  role: "Un rol es un agente con una tarea fija (implementar, revisar bugs, hacer commits): sus instrucciones, sus herramientas y su contexto.",
  profile: "Un perfil dice qué modelo usa cada agente del flujo: más potente = mejor, pero más caro.",
}

const NOTHING_YET: Record<DefWriteKind, string> = {
  flow: "Todavía no hay flujos. Los que vienen con la app aparecen aquí cuando el core arranca; si esperabas verlos, revisa en la barra lateral que el core esté conectado.",
  role: "Todavía no hay roles. Los que vienen con la app aparecen aquí cuando el core arranca; si esperabas verlos, revisa en la barra lateral que el core esté conectado.",
  profile: "Todavía no hay perfiles. Los que vienen con la app aparecen aquí cuando el core arranca; si esperabas verlos, revisa en la barra lateral que el core esté conectado.",
}

const byName = (a: LibraryRow, b: LibraryRow) => nameOf(a.def).localeCompare(nameOf(b.def), "es")

// La biblioteca (`docs/design.html#d-flows`): flujos, roles y perfiles con su origen, su versión vigente y en qué
// proyectos se usan. Los flujos internos (los que lanza el sistema) van aparte y plegados: no se eligen.
export function FlowsView({ projects, route, navigate }: { projects: ClankerProject[]; route?: LibraryRoute; navigate?: (route: LibraryRoute) => void }) {
  const appData = useAppData()
  const mobile = !useWideLayout()
  const [local, setLocal] = useState<LibraryRoute>({ kind: "flow", id: null })
  const location = route ?? local
  const { kind: tab, id: selectedId, archived: showArchived = false } = location
  const go = navigate ?? setLocal
  const setSelectedId = (id: string | null) => go({ kind: tab, id, archived: showArchived })
  const [showInternal, setShowInternal] = useState(false)
  const [creatingProfile, setCreatingProfile] = useState(false)
  // Editando un flujo la vista es solo el editor: sin pestañas ni lista.
  const [editingFlow, setEditingFlow] = useState(false)
  const backButton = useRef<HTMLButtonElement>(null)
  const openedRow = useRef<HTMLButtonElement>(null)

  const flows = useLiveQuery("library:flow", () => appData.defs("flow", { includeArchived: true }), { on: DEF_TRIGGERS })
  const roles = useLiveQuery("library:role", () => appData.defs("role", { includeArchived: true }), { on: DEF_TRIGGERS })
  const profiles = useLiveQuery("library:profile", () => appData.defs("profile", { includeArchived: true }), { on: DEF_TRIGGERS })
  const queries = { flow: flows, role: roles, profile: profiles }
  const reloadAll = () => {
    flows.reload()
    roles.reload()
    profiles.reload()
  }

  const query = queries[tab]
  const defs = useMemo<DefRecord[]>(() => query.data ?? [], [query.data])
  const all = useMemo(() => libraryRows(tab, defs, flows.data ?? [], projects).toSorted(byName), [tab, defs, flows.data, projects])
  const archivedCount = all.filter((r) => r.def.archivedAt !== null).length
  const rows = showArchived ? all : all.filter((r) => r.def.archivedAt === null)
  const choosable = rows.filter((r) => !r.internal)
  const internal = rows.filter((r) => r.internal)
  const current = rows.find((r) => r.def.id === selectedId) ?? choosable[0] ?? internal[0] ?? null
  const internalOpen = showInternal || (current?.internal ?? false)
  const showMobileDetail = mobile && current !== null && current.def.id === selectedId

  useEffect(() => {
    if (showMobileDetail && !editingFlow) backButton.current?.focus()
  }, [showMobileDetail, editingFlow])

  const back = () => {
    setSelectedId(null)
    requestAnimationFrame(() => openedRow.current?.focus())
  }
  const select = (id: string, button: HTMLButtonElement) => {
    openedRow.current = button
    setSelectedId(id)
  }

  const open = (def?: DefRecord) => {
    reloadAll()
    if (def) setSelectedId(def.id)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn("flex flex-none flex-wrap items-center gap-2 border-b px-3 py-2 lg:gap-3 lg:px-4", (editingFlow || showMobileDetail) && "hidden")}>
        <Tabs value={tab} onValueChange={(v) => go({ kind: v as DefWriteKind, id: null, archived: showArchived })} className="gap-0">
          <TabsList className="max-lg:min-h-11">
            {KINDS.map((kind) => (
              <TabsTrigger key={kind} value={kind} className="max-lg:min-h-9">
                {KIND_LABEL[kind].plural} <span className="text-xs tabular-nums opacity-70">{queries[kind].data?.filter((d) => d.archivedAt === null).length ?? ""}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <p className="basis-full text-[13px] text-muted-foreground lg:min-w-0 lg:flex-1 lg:truncate" title={INTRO[tab]}>
          {INTRO[tab]}
        </p>
        {tab === "profile" && profiles.data ? (
          <Button size="sm" variant="secondary" onClick={() => setCreatingProfile(true)}>
            <Plus /> Nuevo perfil
          </Button>
        ) : null}
        {archivedCount > 0 || showArchived ? (
          <div className="flex items-center gap-2">
            <Checkbox id="show-archived" checked={showArchived} onCheckedChange={(v) => go({ kind: tab, id: selectedId, archived: v === true })} />
            <Label htmlFor="show-archived" className="text-[13px] font-normal">
              Mostrar archivados ({archivedCount})
            </Label>
          </div>
        ) : null}
      </div>

      {query.error && !query.data ? (
        <Message>
          <p>No pude leer {KIND_LABEL[tab].plural.toLowerCase()}: {query.error}</p>
          <Button size="sm" variant="secondary" onClick={query.reload}>
            Reintentar
          </Button>
        </Message>
      ) : !query.data ? (
        <Message>Cargando…</Message>
      ) : defs.length === 0 ? (
        <Message>{NOTHING_YET[tab]}</Message>
      ) : (
        <div className={cn("grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)]", !editingFlow && "lg:grid-cols-[minmax(340px,480px)_minmax(0,1fr)]")}>
          <div className={cn("min-h-0 overflow-y-auto lg:border-r", (editingFlow || showMobileDetail) && "hidden")}>
            {rows.length === 0 ? <p className="px-4 py-6 text-[13px] text-muted-foreground">No hay nada que mostrar con los archivados ocultos.</p> : null}
            <ul aria-label={KIND_LABEL[tab].plural} className="divide-y">
              {choosable.map((row) => (
                <Row key={row.def.id} row={row} kind={tab} active={row.def.id === current?.def.id} onSelect={(button) => select(row.def.id, button)} />
              ))}
            </ul>
            {internal.length > 0 ? (
              <div className="border-t">
                <button
                  type="button"
                  aria-expanded={internalOpen}
                  onClick={() => setShowInternal(!internalOpen)}
                  className="flex w-full items-center gap-2 bg-muted/40 px-4 py-2 text-left text-[13px] font-medium hover:bg-muted/60 max-lg:min-h-11"
                >
                  <ChevronRight className={cn("size-3.5 transition-transform", internalOpen && "rotate-90")} />
                  Internos
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">{internal.length}</span>
                </button>
                {internalOpen ? (
                  <>
                    <p className="px-4 pt-2 pb-1 text-xs text-pretty text-muted-foreground">Los lanza el sistema por dentro (feedback de PR, rebase, mantenimiento). Se muestran para que los veas, pero no se eligen como flujo de un proyecto.</p>
                    <ul aria-label="Flujos internos" className="divide-y">
                      {internal.map((row) => (
                        <Row key={row.def.id} row={row} kind={tab} active={row.def.id === current?.def.id} onSelect={(button) => select(row.def.id, button)} />
                      ))}
                    </ul>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className={cn("flex min-h-0 min-w-0 flex-col", mobile && !editingFlow && !showMobileDetail && "hidden")}>
            {showMobileDetail && !editingFlow ? (
              <div className="border-b px-3 py-1">
                <Button ref={backButton} variant="ghost" className="min-h-11" onClick={back}>
                  <ArrowLeft /> Volver a {KIND_LABEL[tab].plural.toLowerCase()}
                </Button>
              </div>
            ) : null}
            {current ? (
              <DefDetail key={current.def.id} row={current} defs={defs} onChanged={open} onFocusChange={setEditingFlow}
                route={current.def.id === selectedId ? location : { kind: tab, id: current.def.id }}
                navigate={go} />
            ) : (
              <p className="px-6 py-6 text-[13px] text-muted-foreground">Elige un {KIND_LABEL[tab].singular} de la lista para ver su contenido y sus versiones.</p>
            )}
          </div>
        </div>
      )}
      {creatingProfile ? <NewProfileDialog profiles={profiles.data ?? []} onCreated={(created) => { reloadAll(); go({ kind: "profile", id: created.id }) }} onClose={() => setCreatingProfile(false)} /> : null}
    </div>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col items-start gap-3 px-6 pt-5 text-[13px] text-muted-foreground">{children}</div>
}

function Row({ row, kind, active, onSelect }: { row: LibraryRow; kind: DefWriteKind; active: boolean; onSelect: (button: HTMLButtonElement) => void }) {
  const { def } = row
  return (
    <li>
      <button
        type="button"
        aria-pressed={active}
        onClick={(event) => onSelect(event.currentTarget)}
        className={cn("flex w-full flex-col items-stretch gap-1 px-4 py-2.5 text-left hover:bg-accent", active && "lg:bg-accent", def.archivedAt !== null && "opacity-70")}
      >
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-[13px] font-medium">{nameOf(def)}</span>
          <span className="flex-none text-xs text-muted-foreground tabular-nums">v{def.currentVersion}</span>
        </span>
        <span className="truncate font-mono text-xs text-muted-foreground">{def.slug}</span>
        <span className="flex flex-wrap items-center gap-1.5">
          <RowPills row={row} />
        </span>
        <span className="truncate text-xs">
          <span className="text-muted-foreground">Se usa en: </span>
          <UsedBy projects={row.projects} internal={kind === "flow" && row.internal} />
        </span>
      </button>
    </li>
  )
}
