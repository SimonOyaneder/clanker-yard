import { X } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Shortcut } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

/** Una sección de Ajustes: `id` es el ancla a la que lleva "Editar filtros". */
export function Section({ id, title, description, children }: { id: string; title: string; description: ReactNode; children: ReactNode }) {
  return (
    <section id={`settings-${id}`} aria-labelledby={`settings-${id}-title`} className="flex min-w-0 scroll-mt-16 flex-col gap-4 rounded-lg border bg-card p-3 [overflow-wrap:anywhere] sm:p-4 lg:scroll-mt-14">
      <header className="flex flex-col gap-0.5">
        <h2 id={`settings-${id}-title`} className="text-sm font-semibold">
          {title}
        </h2>
        <p className="text-[13px] text-muted-foreground">{description}</p>
      </header>
      {children}
    </section>
  )
}

/** Etiqueta, ayuda y el error que impide guardar: el error se lee como alerta y queda ligado al control por `aria-describedby`. */
export function Field({ id, label, hint, error, children }: { id: string; label: ReactNode; hint?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

const CHIP_SEPARATORS = /[,\n]/

/** Una lista de textos cortos (labels, secciones): Enter o coma agrega, Backspace en vacío quita el último y salir del campo agrega lo escrito. */
export function ChipsInput({
  id,
  value,
  onChange,
  placeholder,
  invalid,
  describedBy,
  label,
}: {
  id: string
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  invalid?: boolean
  describedBy?: string
  /** El nombre accesible cuando no hay un `Label` que apunte al campo. */
  label?: string
}) {
  const [text, setText] = useState("")
  const commit = (raw: string) => {
    const added = raw.split(CHIP_SEPARATORS).map((t) => t.trim()).filter((t) => t && !value.includes(t))
    if (added.length) onChange([...value, ...new Set(added)])
    setText("")
  }
  return (
    <div
      className={cn(
        "flex min-h-8 flex-wrap items-center gap-1 rounded-md border bg-background px-1.5 py-1 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        invalid && "border-destructive",
      )}
    >
      {value.map((chip) => (
        <span key={chip} className="inline-flex min-w-0 items-center gap-0.5 rounded bg-muted pr-0.5 pl-1.5 text-xs lg:min-h-5">
          {chip}
          <button
            type="button"
            aria-label={`Quitar ${chip}`}
            onClick={() => onChange(value.filter((c) => c !== chip))}
            className="grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground lg:size-4"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input
        id={id}
        value={text}
        placeholder={value.length ? undefined : placeholder}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => (CHIP_SEPARATORS.test(e.target.value) ? commit(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            // Enter agrega el texto y no envía el formulario ni dispara atajos de la vista.
            e.preventDefault()
            commit(text)
          } else if (e.key === "Backspace" && text === "" && value.length) onChange(value.slice(0, -1))
        }}
        onBlur={() => commit(text)}
        className="h-5 min-w-24 flex-1 bg-transparent px-1 text-[13px] outline-none placeholder:text-muted-foreground"
      />
    </div>
  )
}

/** ⌘S guarda desde cualquier campo de la página. */
export function useSaveShortcut(save: () => void) {
  const latest = useRef(save)
  latest.current = save
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.code !== "KeyS") return
      e.preventDefault()
      latest.current()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
}

/** La barra que queda abajo mientras hay cambios sin guardar. `error` (rojo) es lo que impide o hizo fallar el guardado; `alert` además lo anuncia. */
export function SaveBar({
  message,
  error,
  alert,
  saving,
  canSave,
  onDiscard,
  onSave,
}: {
  message: string
  error: boolean
  alert: boolean
  saving: boolean
  canSave: boolean
  onDiscard: () => void
  onSave: () => void
}) {
  return (
    <div role="region" aria-label="Cambios sin guardar" className="sticky bottom-2 z-10 flex flex-wrap items-center gap-2 rounded-lg border bg-background/95 p-3 shadow-sm backdrop-blur sm:bottom-4 sm:gap-3 sm:px-4">
      <p className={cn("min-w-0 text-[13px] [overflow-wrap:anywhere] max-sm:basis-full", error ? "text-destructive" : "text-muted-foreground")} role={alert ? "alert" : undefined}>
        {message}
      </p>
      <div className="ml-auto flex flex-wrap justify-end gap-2 *:max-lg:min-h-9">
        <Button size="sm" variant="ghost" onClick={onDiscard} disabled={saving}>
          Descartar
        </Button>
        <Button size="sm" onClick={onSave} disabled={saving || !canSave}>
          Guardar cambios
          <Shortcut keys="⌘S" className="ml-1 opacity-70 max-lg:hidden" />
        </Button>
      </div>
    </div>
  )
}
