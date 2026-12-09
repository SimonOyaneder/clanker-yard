import type { CoreState as WindowCoreState } from "@clanker/ui";
import type { CoreSupervisor } from "./core-supervisor";

/** A dónde manda el proxy las llamadas de la ventana: la base del core (`http://127.0.0.1:<puerto>` o la URL del servidor) y sus credenciales. */
export interface CoreEndpoint {
  base: string;
  /** El token de `core.json` (local) o la llave del dispositivo (servidor). */
  token: string;
  /** La llave de la app; solo el core local la pide (la de un dispositivo ya vale como tal). */
  uiKey?: string;
}

export type BackendState =
  | { status: "starting" }
  | { status: "live"; version: string; bootId: string; endpoint: CoreEndpoint }
  | { status: "down"; reason: string };

/**
 * El core con el que habla la ventana: el local que lanza y vigila `createCoreSupervisor`, o uno en modo servidor
 * (`createRemoteCore`). El proxy (`core-proxy.ts`) lee `state()` en cada llamada.
 */
export interface CoreBackend {
  kind: "local" | "remote";
  state(): BackendState;
  onChange(cb: (state: BackendState) => void): () => void;
  /** Conecta (y en local, lanza). Nunca lanza: si falla deja `down` con el motivo. */
  start(): Promise<void>;
  /** Deja de vigilar. No detiene ningún core. */
  close(): void;
}

/** Lo que la ventana sabe del core: si está vivo y su versión. Las credenciales y la base solo las usa el proxy. */
export function windowCoreState(state: BackendState): WindowCoreState {
  return state.status === "live" ? { status: "live", version: state.version } : state;
}

/** El core local como `CoreBackend`: la base es su puerto en 127.0.0.1 y lleva la llave de la app. */
export function localBackend(supervisor: CoreSupervisor, uiKey: string): CoreBackend {
  const map = (state: ReturnType<CoreSupervisor["state"]>): BackendState =>
    state.status === "live"
      ? { status: "live", version: state.version, bootId: state.bootId, endpoint: { base: `http://127.0.0.1:${state.port}`, token: state.token, uiKey } }
      : state;
  return {
    kind: "local",
    state: () => map(supervisor.state()),
    onChange: (cb) => supervisor.onChange((state) => cb(map(state))),
    start: () => supervisor.start(),
    close: () => supervisor.close(),
  };
}
