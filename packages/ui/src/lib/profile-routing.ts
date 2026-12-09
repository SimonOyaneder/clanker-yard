import type { ProfileRouting } from "@clanker/api"

// El balanceo de perfiles tal como se edita: cada eslabón con su perfil (o ninguno todavía) y su tope como texto.
// `null` es "sin balanceo": en un proyecto, usa el de Ajustes; en Ajustes, cada proyecto corre con su perfil fijo.

export interface RouteDraft {
  profile: string | null
  /** El tope en % como texto; vacío es sin tope. */
  maxUsage: string
}

export type RoutingDraft = RouteDraft[] | null

export const MAX_ROUTES = 6

export function draftOfRouting(routing: ProfileRouting | null): RoutingDraft {
  return routing === null ? null : routing.map((r) => ({ profile: r.profile, maxUsage: r.maxUsage === null ? "" : String(r.maxUsage) }))
}

/** Qué corregir para poder guardar, o `undefined` si sirve. */
export function routingProblem(draft: RoutingDraft): string | undefined {
  if (draft === null) return undefined
  if (draft.length === 0) return "Agrega al menos un perfil, o quita el balanceo."
  if (draft.some((r) => r.profile === null)) return "Elige el perfil de cada fila, o quita la fila."
  const seen = new Set<string>()
  for (const { profile } of draft) {
    if (seen.has(profile!)) return `El perfil ${profile} está dos veces: déjalo en una sola fila.`
    seen.add(profile!)
  }
  const bad = draft.find((r) => r.maxUsage.trim() !== "" && !/^(100|[1-9]\d?)$/.test(r.maxUsage.trim()))
  if (bad) return `El tope de ${bad.profile} debe ser un entero de 1 a 100 (el % de uso del plan), o vacío para no poner tope.`
  return undefined
}

/** El balanceo que se guarda; solo se llama con un borrador sin `routingProblem`. */
export function routingOf(draft: RoutingDraft): ProfileRouting | null {
  if (draft === null) return null
  return draft.map((r) => ({ profile: r.profile!, maxUsage: r.maxUsage.trim() === "" ? null : Number(r.maxUsage.trim()) }))
}

export const sameRouting = (a: RoutingDraft, b: RoutingDraft) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))

const normalize = (draft: RoutingDraft) => draft?.map((r) => ({ profile: r.profile, maxUsage: r.maxUsage.trim() }))

/**
 * Agrega una fila al final con el primer perfil que aún no está y sin tope. Si la última fila no tenía tope le pone
 * 80 %: sin tope nunca se pasaría a la fila nueva.
 */
export function addRoute(draft: readonly RouteDraft[], profiles: readonly string[]): RouteDraft[] {
  const free = profiles.find((slug) => !draft.some((r) => r.profile === slug)) ?? null
  const capped = draft.map((r, i) => (i === draft.length - 1 && r.maxUsage.trim() === "" ? { ...r, maxUsage: "80" } : r))
  return [...capped, { profile: free, maxUsage: "" }]
}

/** Los perfiles a los que nunca se llega: los que siguen a una fila sin tope. */
export function unreachable(draft: readonly RouteDraft[]): string[] {
  const open = draft.findIndex((r) => r.maxUsage.trim() === "")
  return open === -1 ? [] : draft.slice(open + 1).flatMap((r) => (r.profile === null ? [] : [r.profile]))
}

/** Mueve la fila `index` una posición (`-1` sube, `1` baja). */
export function moveRoute(draft: readonly RouteDraft[], index: number, by: -1 | 1): RouteDraft[] {
  const target = index + by
  if (target < 0 || target >= draft.length) return [...draft]
  const next = [...draft]
  ;[next[index], next[target]] = [next[target]!, next[index]!]
  return next
}

const RUNTIME_LABEL: Record<string, string> = { "claude-sdk": "Claude", codex: "Codex", opencode: "opencode" }

/** "Claude 42 % · Codex 10 %": el uso que miró el core, para la línea de "ahora elegiría". */
export function usageLine(usage: Record<string, number>): string {
  return Object.entries(usage)
    .map(([runtime, percent]) => `${RUNTIME_LABEL[runtime] ?? runtime} ${percent} %`)
    .join(" · ")
}
