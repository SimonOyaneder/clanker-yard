import { API_MAJOR, createClient } from "@clanker/api";
import type { BackendState, CoreBackend } from "./core-backend";

type Health = Awaited<ReturnType<ReturnType<typeof createClient>["system"]["health"]>>;

export interface RemoteCoreOptions {
  /** La URL del core en modo servidor (`coreServerUrl`), sin `/rpc`. */
  url: string;
  /** La llave de este dispositivo, emparejada con ese core. */
  key: string;
  /** Cada cuánto comprueba que sigue respondiendo; por defecto 5 s. */
  pollMs?: number;
  /** Para los tests: cómo pedir `system.health`. */
  health?: () => Promise<Health>;
}

/** Un motivo que se puede mostrar en el aviso del core caído, según cómo falló la llamada. */
export function remoteFailure(url: string, error: unknown): string {
  if ((error as { status?: number }).status === 401) {
    return `${url} no reconoce esta app: el dispositivo se revocó. Empareja de nuevo en Conexión al core.`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === "fetch failed" || error instanceof TypeError) {
    return `No pude conectar con ${url}. Revisa que Tailscale esté encendido y que el core del servidor esté corriendo.`;
  }
  return `${url} respondió con un error: ${message}`;
}

/**
 * Un core en modo servidor como `CoreBackend` (`docs/server.md`): la app no lo lanza ni lo detiene, solo comprueba
 * cada `pollMs` que responde con la llave del dispositivo. Con otra versión mayor de la API queda `down`: hay que
 * actualizar el servidor (o la app), no relanzar nada.
 */
export function createRemoteCore(opts: RemoteCoreOptions): CoreBackend {
  const health = opts.health ?? (() => createClient({ url: `${opts.url}/rpc`, token: opts.key, origin: "ui" }).system.health());
  let state: BackendState = { status: "starting" };
  let checking = false;
  const listeners = new Set<(state: BackendState) => void>();

  function setState(next: BackendState): void {
    const same =
      next.status === state.status &&
      (next.status !== "live" || (state.status === "live" && state.bootId === next.bootId)) &&
      (next.status !== "down" || (state.status === "down" && state.reason === next.reason));
    if (same) return;
    state = next;
    for (const cb of listeners) cb(state);
  }

  async function check(): Promise<void> {
    if (checking) return;
    checking = true;
    try {
      const h = await health();
      if (h.apiMajor !== API_MAJOR) {
        setState({ status: "down", reason: `El core de ${opts.url} usa la API ${h.apiMajor} y esta app la ${API_MAJOR}: actualiza el que esté atrás.` });
      } else if (!h.uiKey) {
        setState({ status: "down", reason: `${opts.url} no acepta a esta app como ui: empareja de nuevo en Conexión al core.` });
      } else {
        setState({ status: "live", version: h.coreVersion, bootId: h.bootId, endpoint: { base: opts.url, token: opts.key } });
      }
    } catch (error) {
      setState({ status: "down", reason: remoteFailure(opts.url, error) });
    } finally {
      checking = false;
    }
  }

  const timer = setInterval(() => void check(), opts.pollMs ?? 5_000);
  timer.unref();

  return {
    kind: "remote",
    state: () => state,
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async start() {
      if (state.status === "down") setState({ status: "starting" });
      await check();
    },
    close: () => clearInterval(timer),
  };
}
