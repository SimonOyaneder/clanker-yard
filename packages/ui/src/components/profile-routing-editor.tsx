import type { DefRecord, ProjectId } from "@clanker/api"
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react"
import type { ReactNode } from "react"
import { useAppData } from "@/app-data"
import { Hint } from "@/components/common"
import { DefSelect } from "@/components/def-option"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useLiveQuery } from "@/hooks/use-live"
import { addRoute, MAX_ROUTES, moveRoute, unreachable, usageLine, type RoutingDraft } from "@/lib/profile-routing"

interface Props {
  id: string
  value: RoutingDraft
  onChange: (value: RoutingDraft) => void
  profiles: readonly DefRecord[]
  /** Qué pasa sin balanceo, para la persona. */
  emptyText: ReactNode
  /** El perfil con que parte la primera fila al armar un balanceo: el que hoy corre. */
  startFrom: string | null
  error?: string
  /** De qué proyecto mostrar la elección de ahora; sin él, la del balanceo de Ajustes. */
  projectId?: ProjectId
}

// La cadena de perfiles con su tope de uso: gana la primera fila cuyos runtimes están bajo su tope.
export function ProfileRoutingEditor({ id, value, onChange, profiles, emptyText, startFrom, error, projectId }: Props) {
  const slugs = profiles.map((p) => p.slug)
  if (value === null) {
    const start = () => {
      const first = { profile: startFrom ?? slugs[0] ?? null, maxUsage: "" }
      onChange(slugs.length > 1 ? addRoute([first], slugs) : [first])
    }
    return (
      <div className="flex flex-col gap-3">
        <p className="text-[13px] text-muted-foreground">{emptyText}</p>
        <div>
          <Button size="sm" variant="outline" onClick={start} disabled={slugs.length === 0}>
            <Plus /> Armar balanceo
          </Button>
        </div>
        <ChoiceLine projectId={projectId} />
      </div>
    )
  }
  const lost = unreachable(value)
  const canAdd = value.length < MAX_ROUTES && slugs.some((slug) => !value.some((r) => r.profile === slug))
  const set = (index: number, change: Partial<(typeof value)[number]>) => onChange(value.map((r, i) => (i === index ? { ...r, ...change } : r)))
  return (
    <div className="flex flex-col gap-3">
      <ol className="flex flex-col gap-2" aria-label="Perfiles del balanceo, en orden">
        {value.map((route, index) => {
          const rowId = `${id}-${index}`
          return (
            <li key={index} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-2 @md:grid-cols-[1.25rem_minmax(0,1fr)_7.5rem_auto]">
              <span className="text-right text-xs text-muted-foreground tabular-nums">{index + 1}</span>
              <div className="col-span-2 min-w-0 [&_button]:max-lg:min-h-9 @md:col-span-1">
                <Label htmlFor={`${rowId}-profile`} className="sr-only">
                  Perfil {index + 1}
                </Label>
                <DefSelect id={`${rowId}-profile`} size="sm" value={route.profile} defs={profiles} onChange={(profile) => set(index, { profile })} />
              </div>
              <div className="col-start-2 flex min-w-0 items-center gap-1.5 @md:col-start-auto">
                <Label htmlFor={`${rowId}-max`} className="sr-only">
                  Tope de uso del perfil {index + 1}
                </Label>
                <Input
                  id={`${rowId}-max`}
                  value={route.maxUsage}
                  onChange={(e) => set(index, { maxUsage: e.target.value })}
                  inputMode="numeric"
                  placeholder="Sin tope"
                  aria-invalid={!!error}
                  className="h-8 w-full text-[13px] tabular-nums max-lg:min-h-9"
                />
                <span className="text-xs text-muted-foreground">%</span>
              </div>
              <div className="flex items-center *:max-lg:size-9">
                <Hint label="Subir">
                  <Button size="icon-sm" variant="ghost" aria-label={`Subir el perfil ${index + 1}`} disabled={index === 0} onClick={() => onChange(moveRoute(value, index, -1))}>
                    <ArrowUp />
                  </Button>
                </Hint>
                <Hint label="Bajar">
                  <Button size="icon-sm" variant="ghost" aria-label={`Bajar el perfil ${index + 1}`} disabled={index === value.length - 1} onClick={() => onChange(moveRoute(value, index, 1))}>
                    <ArrowDown />
                  </Button>
                </Hint>
                <Hint label="Quitar del balanceo">
                  <Button size="icon-sm" variant="ghost" aria-label={`Quitar el perfil ${index + 1}`} onClick={() => onChange(value.filter((_, i) => i !== index))}>
                    <X />
                  </Button>
                </Hint>
              </div>
            </li>
          )
        })}
      </ol>
      <p className="text-xs text-muted-foreground">
        Al empezar cada corrida gana la primera fila cuyos agentes están bajo su tope: el % de la ventana más llena del plan (5 horas o 7 días en Claude, las de Codex). Sin tope, la fila
        siempre gana. opencode y Claude con API key cuentan 0 %; un plan con la cuota agotada o el login vencido, 100 %. Si todas pasan su tope, va la última.
      </p>
      {lost.length ? (
        <p className="text-xs text-muted-foreground">
          {lost.join(", ")} nunca se {lost.length === 1 ? "usaría" : "usarían"}: va{lost.length === 1 ? "" : "n"} después de una fila sin tope. Ponle tope a esa fila o muévela{lost.length === 1 ? "" : "s"} arriba.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => onChange(addRoute(value, slugs))} disabled={!canAdd}>
          <Plus /> Agregar perfil
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange(null)}>
          Quitar balanceo
        </Button>
      </div>
      <ChoiceLine projectId={projectId} />
    </div>
  )
}

// Lo que haría el core ahora con lo guardado (no con lo que está sin guardar).
function ChoiceLine({ projectId }: { projectId?: ProjectId }) {
  const appData = useAppData()
  const choice = useLiveQuery(`profile-choice:${projectId ?? "defaults"}`, () => appData.profileChoice(projectId), {
    on: ["project.*", "def.*", "connection.*", "breaker.*", "run.finished"],
  })
  if (!choice.data) return null
  const usage = usageLine(choice.data.usage)
  return (
    <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" aria-live="polite">
      <span className="font-medium text-foreground">Ahora, con lo guardado: {choice.data.profile ?? "sin perfil"}.</span> {choice.data.reason}
      {usage ? ` Uso conocido: ${usage}.` : " Todavía no hay uso medido de Claude ni de Codex: cuentan 0 %."}
    </p>
  )
}
