import { createContext, useContext } from "react"

// Acciones que el menú nativo le manda a la UI.
export type MenuAction =
  | "new-project"
  | "send-to-inbox"
  | "command"
  | "refresh"
  | "toggle-sidebar"
  | "back"
  | "forward"
  | "shortcuts"
  | "go-prs"
  | "go-reviews"
  | "go-inbox"
  | "go-learnings"
  | "connection"

export type Theme = "system" | "light" | "dark"
export type Unsubscribe = () => void

// Cómo está el core que aloja el host. `starting` es el arranque inicial o un reintento.
export type CoreState =
  | { status: "starting" }
  | { status: "live"; version: string }
  | { status: "down"; reason: string }

// El core que el host vigila: el local que lanza Electron, o el de un servidor al que se conectó. En el
// navegador de desarrollo no aplica y `Host.core` falta.
export interface CoreLink {
  state(): CoreState
  // Cada cambio de `state()`; el valor anterior no se repite.
  subscribe(cb: () => void): Unsubscribe
  // Relanza el core caído, o vuelve a intentar conectarse al servidor.
  retry(): void
  // Abre el log del core; falta con un core remoto, cuyo log está en el servidor.
  openLogs?(): void
}

// A qué core habla la app: el local o uno en modo servidor (`docs/server.md`), por su URL.
export type CoreTarget = { mode: "local" } | { mode: "remote"; url: string; name: string }

// Un emparejamiento con un core en modo servidor: se pide, una persona lo aprueba con el código y la app se conecta.
export type PairingState =
  | { status: "idle" }
  | { status: "requesting"; url: string }
  | { status: "waiting"; url: string; code: string; expiresAt: number }
  | { status: "failed"; message: string }

export interface ConnectionState {
  target: CoreTarget
  pairing: PairingState
}

// Elegir el core: emparejar la app con un servidor o volver al local. Cambiar de core recarga la ventana.
export interface ConnectionLink {
  state(): ConnectionState
  subscribe(cb: () => void): Unsubscribe
  // Pide el emparejamiento con el core de `url` como `name`; el avance llega por `state().pairing`.
  pair(input: { url: string; name: string }): void
  cancelPairing(): void
  // Vuelve al core local. Falta donde no hay uno (una web servida por el core).
  useLocal?(): void
}

// A dónde lleva un click en una notificación o un link profundo: un proyecto (y quizá una issue) o una decisión de la bandeja.
export type NavTarget = { slug: string; issueId?: string } | { decisionId: string }

// Lo que la UI le pide al sistema que la aloja (Electron o el navegador). Todo lo demás
// entra por `AppData`.
export interface Host {
  core?: CoreLink
  browserHistory?: boolean
  // La web instalada no tiene los controles de navegación del navegador.
  edgeSwipeNavigation?: boolean
  // A qué core se conecta la app y cómo cambiarlo; falta donde no se elige (el navegador de desarrollo).
  connection?: ConnectionLink
  onMenu(cb: (action: MenuAction) => void): Unsubscribe
  // Clicks en notificaciones y links profundos.
  onNavigate(cb: (target: NavTarget) => void): Unsubscribe
  notify(n: { title: string; body: string; target?: NavTarget }): void
  openExternal(url: string): void
  // Abre una ruta del core en el editor; falta si el core no está en este computador.
  openInEditor?(path: string): void
  // El selector nativo de carpetas: la ruta elegida o `null` si se cancela. Falta donde el host no tiene uno (navegador).
  pickDirectory?(): Promise<string | null>
  // La UI siempre sigue `prefers-color-scheme`; el host decide qué valor tiene.
  setTheme(theme: Theme): void
}

const HostContext = createContext<Host | null>(null)
export const HostProvider = HostContext.Provider

export function useHost(): Host {
  const host = useContext(HostContext)
  if (!host) throw new Error("useHost fuera de HostProvider")
  return host
}
