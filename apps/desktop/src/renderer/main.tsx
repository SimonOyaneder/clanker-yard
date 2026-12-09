import "@clanker/ui/styles.css";
import { createClient } from "@clanker/api";
import { App, createCoreAppData, type ConnectionLink, type ConnectionState, type CoreLink, type CoreState, type Host } from "@clanker/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

const { clanker } = window;

// El core que vigila el proceso main (el local o el de un servidor). La UI solo necesita saber si está vivo: la API
// la llama por `clanker-core://`, donde el main pone las credenciales y la base del core de turno.
function coreLink(remote: boolean): CoreLink {
  let state: CoreState = { status: "starting" };
  const listeners = new Set<() => void>();
  clanker.core.onState((next) => {
    state = next;
    for (const cb of listeners) cb();
  });
  return {
    state: () => state,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    retry: clanker.core.retry,
    // El log de un core remoto está en el servidor.
    ...(remote ? {} : { openLogs: clanker.core.openLogs }),
  };
}

function connectionLink(initial: ConnectionState): ConnectionLink {
  let state = initial;
  const listeners = new Set<() => void>();
  clanker.connection.onState((next) => {
    state = next;
    for (const cb of listeners) cb();
  });
  return {
    state: () => state,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    pair: clanker.connection.pair,
    cancelPairing: clanker.connection.cancelPairing,
    useLocal: clanker.connection.useLocal,
  };
}

// Cambiar de core recarga la ventana, así que lo que depende de él (editor, selector de carpetas) se decide una vez aquí.
function hostFor(connection: ConnectionState): Host {
  const remote = connection.target.mode === "remote";
  // Con un core remoto, sus rutas son del servidor: ni el editor ni el selector de carpetas de este computador sirven.
  return {
    core: coreLink(remote),
    connection: connectionLink(connection),
    onMenu: clanker.onMenu,
    onNavigate: clanker.onNavigate,
    notify: clanker.notify,
    openExternal: clanker.openExternal,
    ...(remote ? {} : { openInEditor: clanker.openInEditor, pickDirectory: clanker.pickDirectory }),
    setTheme: clanker.setTheme,
  };
}

// El main reemplaza el token por el real: la ventana nunca lo conoce.
const client = createClient({ url: "clanker-core://core/rpc", token: "lo-pone-el-main", origin: "ui" });

void clanker.connection.state().then((connection) => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App appData={createCoreAppData(client)} host={hostFor(connection)} />
    </StrictMode>,
  );
});
