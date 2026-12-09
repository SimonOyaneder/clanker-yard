import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { clankerDirs, isolatedUiKey } from "@clanker/api/node";
import type { ConnectionState, MenuAction, Theme } from "@clanker/ui";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, safeStorage, shell } from "electron";
import { linkCli } from "./cli-link";
import { coreEntry } from "./core-entry";
import { type CoreBackend, localBackend, windowCoreState } from "./core-backend";
import { CORE_SCHEME, createCoreProxy } from "./core-proxy";
import { createCoreSupervisor, type CoreSupervisor } from "./core-supervisor";
import { createConnectionStore, type ConnectionStore, type SavedTarget } from "./connection-store";
import { createPairing, type Pairing } from "./pairing";
import { createRemoteCore } from "./remote-core";
import { isE2E } from "./e2e";
import { registerHostIpc } from "./host-ipc";
import { loginEnv } from "./login-env";
import { buildMenu } from "./menu";
import { createPrefs } from "./prefs";
import { loadUiKey } from "./ui-key";
import { createMainWindow } from "./window";

const devUrl = process.env.ELECTRON_RENDERER_URL;
const dirs = clankerDirs();

// En los E2E la app no entra al Dock ni a la barra de menú: macOS no la activa al lanzarla y no le quita el foco a nadie.
if (isE2E && process.platform === "darwin") app.setActivationPolicy("accessory");

// Abierta desde el Dock, la app hereda un PATH mínimo y ningún LANG: el core no encontraría `claude` ni `gh`.
if (app.isPackaged) Object.assign(process.env, loginEnv(process.env));

// Lo de Electron (cachés, preferencias) va en una subcarpeta de los datos de Clanker Yard: con
// `CLANKER_HOME` un arranque de prueba no toca nada del usuario.
app.setName("Clanker Yard");
app.setPath("userData", path.join(dirs.dataDir, "desktop"));

const prefs = createPrefs(path.join(app.getPath("userData"), "prefs.json"));

// Se arman al estar `ready`: `safeStorage` (la llave de la app) no está antes.
let uiKey: string;
// El core local; solo existe mientras la app usa el core de este computador.
let supervisor: CoreSupervisor | undefined;
// El core con el que habla la ventana: el local (`supervisor`) o uno en modo servidor (`docs/server.md`).
let backend: CoreBackend | undefined;
let offBackend: () => void = () => {};
let target: SavedTarget = { mode: "local" };
let connections: ConnectionStore;
let pairing: Pairing;

// La ventana llama a la API del core por `clanker-core://`: el proxy pone el token y el puerto vigentes.
// El esquema se declara antes de `ready`.
protocol.registerSchemesAsPrivileged([{ scheme: CORE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);

let mainWindow: BrowserWindow | null = null;
const send = (channel: string, payload: unknown) => mainWindow?.webContents.send(channel, payload);

function setTheme(theme: Theme): void {
  nativeTheme.themeSource = theme;
  prefs.set("theme", theme);
  refreshMenu();
}

const getTheme = (): Theme => {
  const theme = prefs.get<string>("theme", "system");
  return theme === "light" || theme === "dark" ? theme : "system";
};

function openLogs(): void {
  const log = path.join(dirs.logDir, "core.log");
  void shell.openPath(existsSync(log) ? log : dirs.logDir);
}

const connectionState = (): ConnectionState => ({
  target: target.mode === "local" ? { mode: "local" } : { mode: "remote", url: target.url, name: target.name },
  pairing: pairing.state(),
});

/** Arma el backend de `target` y lo arranca. El local lanza (o encuentra) su core; el remoto solo se conecta. */
function useBackend(next: SavedTarget): void {
  offBackend();
  backend?.close();
  target = next;
  if (next.mode === "local") supervisor ??= newSupervisor();
  else supervisor = undefined;
  const current = next.mode === "local" ? localBackend(supervisor!, uiKey) : createRemoteCore({ url: next.url, key: next.key });
  backend = current;
  offBackend = current.onChange((state) => send("core:state", windowCoreState(state)));
  send("core:state", windowCoreState(current.state()));
  void current.start();
}

/**
 * Cambia de core y recarga la ventana: todo lo que muestra sale del core nuevo. Al pasar al servidor se detiene el
 * core local (con drain), para que no sigan corriendo agentes aquí sin que se vean; lo cortado sigue al volver a él.
 */
async function switchTarget(next: SavedTarget): Promise<void> {
  try {
    connections.save(next);
  } catch (error) {
    dialog.showErrorBox("No se pudo guardar la conexión", error instanceof Error ? error.message : String(error));
    return;
  }
  if (target.mode === "local" && next.mode === "remote") {
    await supervisor?.shutdownCore().catch((error: unknown) => console.error("no pude detener el core local", error));
  }
  useBackend(next);
  send("connection:state", connectionState());
  refreshMenu();
  mainWindow?.webContents.reload();
}

const newSupervisor = () =>
  createCoreSupervisor({
    dataDir: dirs.dataDir,
    logDir: dirs.logDir,
    entry: coreEntry({ isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath }),
    uiKey,
  });

// "Salir y detener agentes": el cierre normal de la app no toca el core. Con un servidor no se ofrece: ese core no es de la app.
async function quitAndStopAgents(): Promise<void> {
  try {
    await supervisor?.shutdownCore();
  } catch (error) {
    dialog.showErrorBox("No se pudo detener el core", error instanceof Error ? error.message : String(error));
    return;
  }
  app.quit();
}

// El lanzador `clanker` vive dentro de la app (`resources/bin`); el symlink lo hace alcanzable desde una terminal y desde `.mcp.json`.
function installCli(): void {
  if (!app.isPackaged) {
    dialog.showErrorBox("Comando clanker", "Solo la app instalada trae el lanzador. En desarrollo: npm run build -w @clanker/cli && npm link -w @clanker/cli.");
    return;
  }
  try {
    const { link, onPath } = linkCli({
      launcher: path.join(process.resourcesPath, "bin/clanker"),
      binDir: path.join(homedir(), ".local/bin"),
      pathEnv: process.env.PATH,
    });
    void dialog.showMessageBox({
      message: `Comando instalado en ${link}`,
      detail: onPath ? "Ya puedes correr `clanker --help` en una terminal nueva." : `${path.dirname(link)} no está en tu PATH: agrégalo a tu shell para usar \`clanker\`.`,
    });
  } catch (error) {
    dialog.showErrorBox("No se pudo instalar el comando clanker", error instanceof Error ? error.message : String(error));
  }
}

function refreshMenu(): void {
  buildMenu({
    send: (action: MenuAction) => send("menu", action),
    theme: getTheme(),
    setTheme,
    openLogs,
    installCli,
    quitAndStopAgents: () => void quitAndStopAgents(),
    remote: target.mode === "remote",
    devTools: !!devUrl,
  });
}

function openMainWindow(): void {
  mainWindow = createMainWindow(prefs, {
    preload: path.join(import.meta.dirname, "../preload/index.cjs"),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111114" : "#fcfcfd",
  });
  mainWindow.on("closed", () => (mainWindow = null));
  if (devUrl) void mainWindow.loadURL(devUrl);
  else void mainWindow.loadFile(path.join(import.meta.dirname, "../renderer/index.html"));
}

void app.whenReady().then(() => {
  // La app empaquetada trae su ícono en el bundle (`build/icon.icns`); en desarrollo el Dock mostraría el de Electron.
  if (!app.isPackaged && !isE2E && process.platform === "darwin") app.dock?.setIcon(path.join(app.getAppPath(), "build/icon.png"));
  // Con `CLANKER_HOME` no se toca el llavero.
  uiKey = process.env.CLANKER_HOME ? isolatedUiKey(process.env.CLANKER_HOME) : loadUiKey(path.join(app.getPath("userData"), "ui-key"), safeStorage);
  // El core local se lanza como proceso (nunca se importa); con un servidor elegido no se lanza nada aquí.
  connections = createConnectionStore(path.join(app.getPath("userData"), "connection.json"), safeStorage);
  pairing = createPairing({
    onState: () => send("connection:state", connectionState()),
    onPaired: ({ url, name, key }) => void switchTarget({ mode: "remote", url, name, key }),
  });
  nativeTheme.themeSource = getTheme();
  nativeTheme.on("updated", () => mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#111114" : "#fcfcfd"));

  protocol.handle(
    CORE_SCHEME,
    createCoreProxy({
      endpoint: () => {
        const state = backend?.state();
        return state?.status === "live" ? state.endpoint : undefined;
      },
    }),
  );
  ipcMain.handle("core:state", () => windowCoreState(backend?.state() ?? { status: "starting" }));
  ipcMain.on("core:retry", () => void backend?.start());
  ipcMain.on("core:open-logs", openLogs);
  ipcMain.handle("connection:state", () => connectionState());
  ipcMain.on("connection:pair", (_e, raw: unknown) => {
    const { url, name } = (raw ?? {}) as { url?: unknown; name?: unknown };
    if (typeof url === "string" && typeof name === "string") pairing.start({ url, name });
  });
  ipcMain.on("connection:cancel-pairing", () => pairing.cancel());
  ipcMain.on("connection:use-local", () => {
    if (target.mode === "remote") void switchTarget({ mode: "local" });
  });
  app.on("before-quit", () => backend?.close());
  registerHostIpc({ getWindow: () => mainWindow, setTheme });

  useBackend(connections.load());
  refreshMenu();
  openMainWindow();

  app.on("activate", () => {
    if (!BrowserWindow.getAllWindows().length) openMainWindow();
    else if (!isE2E) mainWindow?.show();
  });
});

// Cerrar la ventana (o la app) no detiene el core: los flujos siguen.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// La UI no navega fuera de la app ni abre ventanas: los links pasan por `Host.openExternal`.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    const ok = url.startsWith("file://") || (!!devUrl && url.startsWith(devUrl));
    if (!ok) event.preventDefault();
  });
});
