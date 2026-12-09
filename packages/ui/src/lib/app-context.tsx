import type { CachedIssue, ClankerProject, DecisionId, Lane, RunId } from "@clanker/api"
import { createContext, useContext } from "react"

/** Los módulos de la app: cada uno es una vista de la barra lateral. */
export type Module = "projects" | "prs" | "reviews" | "connections" | "inbox" | "learnings" | "flows" | "settings"
export const MODULES: readonly Module[] = ["projects", "prs", "reviews", "connections", "inbox", "learnings", "flows", "settings"]

// Acciones globales: las usan los menús contextuales, la paleta ⌘K, la barra lateral y los atajos.
export interface AppActions {
  /** Va al módulo (la Bandeja, sin una decisión elegida). */
  goModule: (module: Module) => void
  openPalette: () => void
  openShortcuts: () => void
  /** Abre el diálogo para elegir el core (local o un servidor); `null` donde el host no deja elegir. */
  openConnection: (() => void) | null
  toggleSidebar: () => void
  selectProject: (slug: string) => void
  openIssue: (issue: CachedIssue) => void
  openRun: (slug: string, runId: RunId) => void
  /** Abre la decisión en la bandeja (`/inbox/:decision`). */
  openDecision: (id: DecisionId) => void
  openNewProject: () => void
  /** Abre el diálogo para mandar una issue de Linear al inbox. */
  openSendToInbox: () => void
  /** Lanza el flujo del proyecto sobre la issue y avisa el resultado con un toast. */
  startRun: (project: ClankerProject, issue: CachedIssue) => Promise<void>
  /** Cambia cuántas corridas del carril dev puede tener el proyecto a la vez. */
  setParallel: (project: ClankerProject, parallel: number) => Promise<void>
  /** Cambia cuántas corridas caben en un carril de la máquina (`from` es la capacidad de antes, para deshacer). */
  setLanes: (lane: Lane, capacity: number, from: number) => Promise<void>
  toggleMaintenance: (project: ClankerProject) => Promise<void>
  /** Saca la issue de la cola (`skipped`) o la devuelve; el toast permite deshacerlo. */
  skipIssue: (project: ClankerProject, issue: CachedIssue, skipped: boolean) => Promise<void>
  /** La sube al principio de la cola; el toast permite deshacerlo. */
  boostIssue: (project: ClankerProject, issue: CachedIssue) => Promise<void>
  /** Abre Ajustes del proyecto en la sección de filtros de la cola. */
  editQueueFilters: () => void
  editProjectArchive: () => void
  /** Abre Ajustes del proyecto en Flujo y parámetros, donde se elige el flujo y el perfil por defecto. */
  editFlow: () => void
  /** Abre Ajustes del proyecto en Proyecto del tracker, donde se elige de qué proyecto de Linear sale la cola. */
  editTrackerProject: () => void
  openExternal: (url: string) => void
  refresh: () => void
  goConnections: () => void
  /** Va a Conexiones e inicia el login de Linear en el navegador. */
  connectLinear: () => void
  /** Va a Conexiones, prueba Claude y avisa el resultado con un toast. */
  testClaude: () => Promise<void>
  /** Va a Conexiones, prueba Codex (lo conecta si responde) y avisa el resultado con un toast. */
  testCodex: () => Promise<void>
  /** Va a Conexiones y pide confirmar la desconexión de Codex. */
  disconnectCodex: () => void
  /**
   * Prueba ya, sin esperar al próximo reintento, los breakers abiertos que frenan al proyecto (todos sin proyecto, o
   * solo el de `scope`) y avisa con un toast cuáles se reanudaron y cuáles siguen en pausa.
   */
  retryBreakers: (project: ClankerProject | null, scope?: string) => Promise<void>
}

export const AppActionsContext = createContext<AppActions | null>(null)

export function useAppActions(): AppActions {
  const ctx = useContext(AppActionsContext)
  if (!ctx) throw new Error("useAppActions fuera de AppActionsContext")
  return ctx
}
