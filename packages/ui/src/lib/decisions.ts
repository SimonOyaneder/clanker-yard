import { APPROVE_LOCAL_PUBLISH, type Decision, type DecisionKind, type ProjectId } from "@clanker/api"

/** Un `gate` y un `needs_human` estacionan su corrida; el resto no detiene nada (`docs/design.html#d-ui`, Bandeja de decisiones). */
export const isBlocking = (d: Pick<Decision, "kind">) => d.kind === "gate" || d.kind === "needs_human"

/** Pendiente y bloqueante: hay una corrida estacionada que espera a una persona. */
export const parksRun = (d: Pick<Decision, "kind" | "status">) => d.status === "pending" && isBlocking(d)

/**
 * Lo único que entra a la Bandeja: lo que espera una respuesta o una acción de una persona. Las notas
 * (`review_note`, `note`) son contexto del trabajo del agente: no se pierden, pero se leen en su corrida y en su PR.
 */
export const ACTIONABLE_KINDS: DecisionKind[] = ["gate", "question", "needs_human", "alert"]

/** Las notas que dejan los agentes y el sistema: no esperan nada de nadie. */
export const NOTE_KINDS: DecisionKind[] = ["review_note", "note"]

/** La opción con la que se marca vista una decisión que no bloquea y no trae opciones propias. */
export const SEEN = "seen"

export const KIND_LABEL: Record<DecisionKind, string> = {
  gate: "Aprobación",
  needs_human: "Necesita ayuda",
  review_note: "Nota de revisión",
  note: "Nota",
  question: "Pregunta",
  alert: "Alerta",
}

export const KIND_HINT: Record<DecisionKind, string> = {
  gate: "La corrida espera que elijas cómo seguir.",
  needs_human: "Un paso no pudo seguir o la corrida llegó a su límite de gasto o de pasos.",
  review_note: "Algo que dejó la revisión (un hallazgo sin resolver, un CI rojo ajeno). La corrida siguió sin esperarla.",
  note: "Un aviso o una propuesta del sistema. No detiene nada.",
  question: "Elige el repositorio o decide qué hacer con un PR. Las demás corridas siguen.",
  alert: "Algo del entorno que pide tu atención (una credencial vencida, un breaker abierto). Lo demás sigue corriendo.",
}

const FORCE = "force:"

/** Los gates antiguos solo tienen etiquetas. El diagnóstico empieza después de la línea vacía. */
export function decisionDetail(decision: Pick<Decision, "kind" | "body">): string {
  if (decision.kind !== "gate") return decision.body
  const split = decision.body.indexOf("\n\n")
  return split < 0 ? "" : decision.body.slice(split + 2)
}

/** Cómo se lee una opción de `decision.options`. En un gate el cuerpo trae una línea `id: etiqueta` por opción. */
export function optionLabel(decision: Pick<Decision, "kind" | "body">, option: string): string {
  if (decision.kind === "gate") {
    const line = decision.body.split("\n\n", 1)[0]?.split("\n").find((l) => l.startsWith(`${option}: `))
    return line ? line.slice(option.length + 2) : option
  }
  if (decision.kind === "needs_human") {
    if (option === "retry") return "Reintentar el paso"
    if (option === "retry:latest-profile") return "Reintentar con el perfil vigente"
    if (option === "continue:latest-profile") return "Continuar con el perfil vigente"
    if (option === "cancel") return "Cancelar la corrida"
    if (option === "continue") return "Continuar"
    if (option.startsWith(FORCE)) return `Seguir como "${option.slice(FORCE.length)}"`
  }
  return option === SEEN ? "Marcar como vista" : option
}

/** Una opción con efectos que requieren atención: se pinta aparte y conserva su atajo. */
export const isDestructive = (option: string) => option === "cancel" || option === APPROVE_LOCAL_PUBLISH

/**
 * Lo que se puede elegir con 1 a 9: las opciones de la decisión o, si no hay ninguna que elegir, marcarla vista.
 * Una alerta sin opciones (la de un breaker) no se resuelve a mano: el core la cierra cuando la causa se va.
 */
export function optionsOf(decision: Pick<Decision, "kind" | "options">): string[] {
  if (decision.options.length) return decision.options
  return isBlocking(decision) || decision.kind === "alert" ? [] : [SEEN]
}

/** Con opciones concretas, un texto libre cerraría la pregunta sin ejecutar ninguna acción. */
export const takesText = (decision: Pick<Decision, "kind" | "status" | "options">) =>
  decision.status === "pending" && !isBlocking(decision) && decision.kind !== "alert" && !decision.options.length

/** Lo que se eligió o respondió, para leerlo en las resueltas. */
export function resolutionText(decision: Decision): string | null {
  const option = decision.resolution?.option
  return option == null ? null : optionLabel(decision, option)
}

export type InboxTab = "pending" | "resolved"

export interface InboxFilter {
  tab: InboxTab
  projectId: ProjectId | null
  kind: DecisionKind | null
}

/**
 * Lo que muestra la lista. Las pendientes van con las que estacionan una corrida primero (esas esperan
 * a alguien), cada grupo de la más reciente a la más antigua; las resueltas, por cuándo se cerraron.
 */
export function visibleDecisions(decisions: Decision[], filter: InboxFilter): Decision[] {
  const matching = decisions.filter(
    (d) => (filter.tab === "pending") === (d.status === "pending") && (!filter.projectId || d.projectId === filter.projectId) && (!filter.kind || d.kind === filter.kind),
  )
  if (filter.tab === "resolved") return matching.sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
  return matching.sort((a, b) => Number(parksRun(b)) - Number(parksRun(a)) || b.createdAt - a.createdAt)
}

/** Cuántas decisiones se resolvieron desde las 00:00 de hoy. */
export function resolvedToday(decisions: Decision[], now: number): number {
  const start = new Date(now).setHours(0, 0, 0, 0)
  return decisions.filter((d) => d.status !== "pending" && d.resolvedAt !== null && d.resolvedAt >= start).length
}

export const RESOLVED_LABEL: Record<Decision["status"], string> = {
  pending: "pendiente",
  accepted: "aceptada",
  rejected: "rechazada",
  answered: "respondida",
  expired: "venció",
  superseded: "ya no aplica",
}

export const RESOLVED_HINT: Record<Decision["status"], string> = {
  pending: "Espera a una persona.",
  accepted: "Alguien la aceptó.",
  rejected: "Alguien la rechazó.",
  answered: "Alguien eligió una opción o respondió.",
  expired: "Se cumplió el plazo para responder.",
  superseded: "La situación cambió y ya no hace falta responder.",
}
