import type { CachedIssue, ClankerProject, DefRecord } from "@clanker/api"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type RepoRow, useAppData } from "@/app-data"
import { Field, SaveBar, Section, useSaveShortcut } from "@/components/settings-form/settings-fields"
import { Switch } from "@/components/ui/switch"
import { ConfigPortSection } from "@/components/project-settings/config-port-section"
import { SettingsNav, type SettingsNavItem } from "@/components/settings-form/settings-nav"
import { ConventionsSection, FlowSection, LimitsSection, ProfileRoutingSection, QueueSection, ReposSection, StatusMappingSection, TrackerSection } from "@/components/project-settings/settings-sections"
import { Skeleton } from "@/components/ui/skeleton"
import { useLive, useLiveQuery } from "@/hooks/use-live"
import { allParamSpecs, changedSections, draftOf, flowParamGroups, managedParams, patchOf, sameValue, type ProjectDraft, undoPatch, validateProjectDraft } from "@/lib/project-settings"
import { undoable } from "@/lib/undoable"
import { PageLoadError } from "@/components/page-load-error"

/** Lo que la pestaña le da a la paleta y al resto de la app: si hay cambios y cómo guardarlos o descartarlos. */
export interface SettingsControls {
  dirty: boolean
  /** Hay cambios, pero alguno no se puede guardar todavía. */
  blocked: boolean
  save: () => void
  discard: () => void
}

interface TabProps {
  project: ClankerProject
  /** La sección a la que llevar al abrir (`queue` desde "Editar filtros"); `onFocused` avisa que ya se hizo. */
  focus: string | null
  onFocused: () => void
  onControls: (controls: SettingsControls | null) => void
}

// La pestaña Ajustes: edita un borrador y lo guarda de una vez con `projects.update`, con un toast que lo deshace.
export function ProjectSettingsTab(props: TabProps) {
  const appData = useAppData()
  const { project } = props
  const query = useLiveQuery(`settings:${project.id}`, async () => {
    const [flows, profiles, repos, issues] = await Promise.all([appData.defs("flow"), appData.defs("profile"), appData.repos(), appData.issues(project.id)])
    return { flows, profiles, repos, issues }
  }, { on: ["project.*", "def.*", "pack.*", "repo.added", "issue.synced"] })
  if (query.data) return <SettingsForm key={project.id} {...props} {...query.data} />
  if (query.error) {
    return <PageLoadError title="No pude leer los ajustes" message={query.error} onRetry={query.reload} />
  }
  return (
    <div className="mx-auto flex max-w-[900px] flex-col gap-4">
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  )
}

interface Loaded {
  flows: DefRecord[]
  profiles: DefRecord[]
  repos: RepoRow[]
  issues: CachedIssue[]
}

const navOf = (project: ClankerProject): SettingsNavItem[] => [
  { id: "repos", label: "Repos" },
  ...(project.tracker === "local" || project.kind === "inbox" ? [] : [{ id: "tracker", label: "Proyecto del tracker" }]),
  { id: "queue", label: "Filtros de la cola" },
  { id: "status", label: "Mapeo de estados" },
  { id: "flow", label: "Flujo y parámetros" },
  { id: "profile-routing", label: "Balanceo de perfiles" },
  { id: "limits", label: "Apilado y gasto" },
  { id: "conventions", label: "Convenciones" },
  { id: "config", label: "Exportar e importar" },
  { id: "archive", label: "Archivo del proyecto" },
]

function SettingsForm({ project, focus, onFocused, onControls, flows, profiles, repos, issues }: TabProps & Loaded) {
  const appData = useAppData()
  const live = useLive()
  const managed = useMemo(() => managedParams(flows), [flows])
  const base = useMemo(() => draftOf(project, managed), [project, managed])
  // `edit` es lo que la persona cambió; sin cambios se ve el proyecto tal como llega del core.
  const [edit, setEdit] = useState<ProjectDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Cuando el proyecto ya refleja lo editado (tras guardar o al volver a como estaba), se vuelve a seguirlo.
  if (edit && sameValue(edit, base)) setEdit(null)
  const draft = edit ?? base

  const groups = useMemo(() => flowParamGroups(flows, draft.defaultFlowId), [flows, draft.defaultFlowId])
  const specs = useMemo(() => allParamSpecs(flows, draft.defaultFlowId), [flows, draft.defaultFlowId])
  const shownSpecs = useMemo(() => [...groups.own, ...groups.triggered], [groups])
  const problems = useMemo(() => validateProjectDraft(draft, shownSpecs), [draft, shownSpecs])
  const problemList = Object.values(problems)
  const dirty = edit !== null
  const patch = useMemo(() => patchOf(draft, base, project, specs), [draft, base, project, specs])
  const observed = useMemo(() => {
    const byRaw = new Map(issues.map((i) => [i.rawStatus, i.status] as const))
    return [...byRaw].map(([rawStatus, status]) => ({ rawStatus, status }))
  }, [issues])

  const update = useCallback(
    (change: Partial<ProjectDraft>) => {
      setEdit({ ...draft, ...change })
      setSaveError(null)
    },
    [draft],
  )

  const save = useCallback(async () => {
    if (!dirty || saving || problemList.length) return
    setSaving(true)
    const failure = await undoable(
      `Ajustes de ${project.name} guardados: ${changedSections(patch).join(", ")}`,
      () => appData.updateProject({ id: project.id, ...patch }),
      () => appData.updateProject({ id: project.id, ...undoPatch(project, patch) }),
    )
    setSaving(false)
    setSaveError(failure)
    if (!failure) live.refresh()
  }, [dirty, saving, problemList.length, project, patch, appData, live])
  const discard = useCallback(() => {
    setEdit(null)
    setSaveError(null)
  }, [])

  // La paleta usa los mismos controles que ⌘S.
  const latest = useRef({ save, discard })
  latest.current = { save, discard }
  useSaveShortcut(() => void latest.current.save())
  const blocked = dirty && problemList.length > 0
  useEffect(() => {
    onControls({ dirty, blocked, save: () => void latest.current.save(), discard: () => latest.current.discard() })
    return () => onControls(null)
  }, [dirty, blocked, onControls])

  // "Editar filtros" y compañía llevan a su sección. Con un menú todavía abierto (se está cerrando) el foco no se queda: se espera a que se vaya.
  useEffect(() => {
    if (!focus) return
    let frame = 0
    let waited = 0
    const arrive = () => {
      if (document.querySelector('[role="menu"]') && waited++ < 60) {
        frame = requestAnimationFrame(arrive)
        return
      }
      const section = document.getElementById(`settings-${focus}`)
      section?.scrollIntoView({ block: "start" })
      section?.querySelector<HTMLElement>("input, [role=combobox], [role=switch]")?.focus({ preventScroll: true })
      onFocused()
    }
    frame = requestAnimationFrame(arrive)
    return () => cancelAnimationFrame(frame)
  }, [focus, onFocused])

  const shared = { draft, update, problems }
  return (
    <div className="@container w-full">
      <div className="mx-auto flex max-w-[1108px] flex-col gap-4 @4xl:flex-row @4xl:gap-8">
        <SettingsNav items={navOf(project)} />
        <div className="@container flex max-w-[900px] min-w-0 flex-1 flex-col gap-4 wrap-anywhere max-lg:[&_[data-slot=button]]:min-h-10 max-lg:[&_[data-slot=input]]:min-h-10 max-lg:[&_[data-slot=input]]:text-base max-lg:[&_[data-slot=select-trigger]]:min-h-10">
          <ReposSection {...shared} project={project} registered={repos} />
          {project.tracker === "local" || project.kind === "inbox" ? null : <TrackerSection {...shared} project={project} />}
          <QueueSection {...shared} />
          <StatusMappingSection {...shared} project={project} observed={observed} />
          <FlowSection {...shared} flows={flows} profiles={profiles} groups={groups} />
          <ProfileRoutingSection {...shared} profiles={profiles} project={project} />
          <LimitsSection {...shared} />
          <ConventionsSection {...shared} hasContext={project.conventions.context !== undefined} />
          <ConfigPortSection project={project} disabled={dirty} />
          <Section id="archive" title="Archivo del proyecto" description="Al archivar, el proyecto conserva su historial. Puedes abrirlo desde Archivados en la barra lateral o buscarlo con ⌘K.">
            <Field id="project-archived" label="Proyecto archivado" hint="Al desarchivar, el proyecto vuelve a la lista principal con el desarrollo pausado.">
              <Switch id="project-archived" aria-describedby="project-archived-hint" checked={draft.archived} onCheckedChange={(archived) => update({ archived })} />
            </Field>
          </Section>

          {dirty ? (
            <SaveBar
              message={saveError ?? (problemList.length ? `${problemList.length === 1 ? "Un campo necesita" : `${problemList.length} campos necesitan`} corrección para guardar. Está marcado arriba.` : `Cambios sin guardar en ${changedSections(patch).join(", ")}.`)}
              error={problemList.length > 0 || saveError !== null}
              alert={saveError !== null}
              saving={saving}
              canSave={problemList.length === 0}
              onDiscard={discard}
              onSave={() => void save()}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
