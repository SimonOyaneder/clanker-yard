// Subpath `@clanker/api/node`: paths por SO, `core.json` y `ensureCore` (`docs/design.html#d-data`).
// Solo Node; la UI no lo importa.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as z from "zod";
import { createClient, type Client } from "./client";
import { API_MAJOR } from "./contract";
import type { ClientOrigin } from "./domain";

export interface ClankerDirs {
  /** `clanker.db`, `core.json`, `core.lock`, `artifacts/`, `transcripts/`, `backups/`, `worktrees/`. */
  dataDir: string;
  /** `core.log`. */
  logDir: string;
}

export interface ClankerDirsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Dónde vive todo en cada SO. `CLANKER_HOME` pisa todo (tests y fixtures): datos en esa carpeta y
 * logs en `<CLANKER_HOME>/logs`.
 */
export function clankerDirs(opts: ClankerDirsOptions = {}): ClankerDirs {
  const { platform = process.platform, env = process.env, home = homedir() } = opts;
  const p = platform === "win32" ? path.win32 : path.posix;

  if (env.CLANKER_HOME) return { dataDir: env.CLANKER_HOME, logDir: p.join(env.CLANKER_HOME, "logs") };

  switch (platform) {
    case "darwin":
      return {
        dataDir: p.join(home, "Library", "Application Support", "Clanker Yard"),
        logDir: p.join(home, "Library", "Logs", "Clanker Yard"),
      };
    case "win32":
      return {
        dataDir: p.join(env.APPDATA ?? p.join(home, "AppData", "Roaming"), "Clanker Yard"),
        logDir: p.join(env.LOCALAPPDATA ?? p.join(home, "AppData", "Local"), "Clanker Yard"),
      };
    default:
      return {
        dataDir: p.join(env.XDG_DATA_HOME || p.join(home, ".local", "share"), "clanker-yard"),
        logDir: p.join(env.XDG_STATE_HOME || p.join(home, ".local", "state"), "clanker-yard"),
      };
  }
}

/**
 * Dónde escribe `core.log` un core sobre `dataDir` cuando nadie le pasa `--log-dir`: la carpeta de logs
 * del SO solo si `dataDir` es la de la app; si no (un test, un `--data-dir` a mano), `<dataDir>/logs`,
 * para no mezclar sus arranques con los del core real.
 */
export function logDirFor(dataDir: string, opts: ClankerDirsOptions = {}): string {
  const dirs = clankerDirs(opts);
  const p = (opts.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  return p.resolve(dataDir) === p.resolve(dirs.dataDir) ? dirs.logDir : p.join(dataDir, "logs");
}

/** Lo que el core publica en `core.json` cuando ya escucha: cómo llegar a él. */
export const CoreJson = z.object({
  pid: z.int().positive(),
  port: z.int().positive(),
  /** Va en `Authorization: Bearer`. */
  token: z.string(),
  version: z.string(),
  apiMajor: z.int().nonnegative(),
  bootId: z.string(),
});
export type CoreJson = z.infer<typeof CoreJson>;

export const coreJsonPath = (dataDir: string) => path.join(dataDir, "core.json");

/**
 * Con este archivo en `dataDir` ningún core arranca sobre esa carpeta: ni la app, ni la CLI, ni un `clanker mcp`
 * que quedó vivo. Es para quien usa solo un core de servidor y no quiere que uno local corra agentes a escondidas;
 * se vuelve a usar el local borrándolo.
 */
export const coreDisabledPath = (dataDir: string) => path.join(dataDir, "local-core.disabled");

/** El error que explica por qué no hay core local, o `undefined` si no está deshabilitado. */
export function coreDisabledError(dataDir: string): string | undefined {
  const file = coreDisabledPath(dataDir);
  return existsSync(file) ? `El core local está deshabilitado: existe ${file}. Bórralo para volver a usarlo.` : undefined;
}

/** `core.json` es de un solo usuario: tiene el token de la API. La escritura es atómica. */
export function writeCoreJson(dataDir: string, info: CoreJson): void {
  const file = coreJsonPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function removeCoreJson(dataDir: string): void {
  rmSync(coreJsonPath(dataDir), { force: true });
}

/** `undefined` si no hay `core.json`; lanza si existe pero no tiene la forma esperada. */
export function readCoreJson(dataDir: string): CoreJson | undefined {
  let text: string;
  try {
    text = readFileSync(coreJsonPath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = CoreJson.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new Error(
      `${coreJsonPath(dataDir)} no tiene la forma esperada (${z.prettifyError(parsed.error)}). Bórralo si no hay un core corriendo.`,
    );
  }
  return parsed.data;
}

/**
 * Lo único de la llave de la app que llega al core: su SHA-256 en hex. La llave misma (32 bytes
 * aleatorios) nunca sale del main; el core compara el hash de lo que le presentan.
 */
export const hashUiKey = (key: string): string => createHash("sha256").update(key).digest("hex");

/**
 * La llave de la app con `CLANKER_HOME` (tests, demo, e2e): no hay llavero ni secreto, y la app y un core de
 * demo que ya corre tienen que ponerse de acuerdo sin pasarse nada. Sin valor de seguridad: no es la del usuario real.
 */
export const isolatedUiKey = (home: string): string => `isolated:${home}`;

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: el proceso existe pero es de otro usuario.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const HEALTH_TIMEOUT_MS = 2_000;

export interface CoreConnection {
  info: CoreJson;
  client: Client;
  /** Lo que respondió `system.health` en esta conexión. */
  health: CoreHealth;
}

type CoreHealth = Awaited<ReturnType<Client["system"]["health"]>>;

/**
 * Se conecta al core que describe `core.json` si su pid vive y `system.health` responde con el
 * mismo `bootId`. `undefined` si no hay core sano.
 */
export async function connectToCore(
  dataDir: string,
  origin: ClientOrigin,
  uiKey?: string,
): Promise<CoreConnection | undefined> {
  const info = readCoreJson(dataDir);
  if (!info || !isPidAlive(info.pid)) return undefined;
  const url = `http://127.0.0.1:${info.port}/rpc`;
  try {
    // El sondeo no se declara `ui`: un core que no reconoce la llave rechazaría ese origin en vez de responder.
    const probe = createClient({ url, token: info.token, origin: "cli", uiKey });
    const health = await probe.system.health(undefined, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (health.bootId !== info.bootId) return undefined;
    // Con ese mismo core `ui` tampoco sirve para pedirle que se apague (`ensureCore` lo reemplaza): va como `cli`.
    const client = createClient({ url, token: info.token, origin: origin === "ui" && !health.uiKey ? "cli" : origin, uiKey });
    return { info, client, health };
  } catch {
    // Sin respuesta: el core murió, está arrancando o el puerto lo tomó otro proceso.
    return undefined;
  }
}

export interface EnsureCoreOptions {
  /** Carpeta de datos; la app siempre la pasa, el core no adivina. Ver `clankerDirs`. */
  dataDir: string;
  /** Carpeta de `core.log`. Sin ella el core usa `logDirFor(dataDir)`. */
  logDir?: string;
  /** `core/main.js` empaquetado: lo lanza `process.execPath` con `ELECTRON_RUN_AS_NODE=1`. */
  entry: string;
  origin: ClientOrigin;
  /**
   * La llave de la app (solo el main de Electron la pasa). El core nuevo recibe su hash por stdin, que
   * ningún otro proceso puede leer, y un core vivo que no la reconoce se reemplaza como uno de otro `apiMajor`.
   */
  uiKey?: string;
  /** El `apiMajor` de quien llama; un core con otro se reemplaza. Por defecto el `API_MAJOR` de este paquete. */
  apiMajor?: number;
  /** Cuánto esperar a un core nuevo, por defecto 15 s. */
  timeoutMs?: number;
  /** Cuánto esperar a que un core con otro `apiMajor` termine de apagarse (drain), por defecto 90 s: 60 s de acciones, 10 s de SIGKILL y lo que tarden los pasos en soltarse. */
  shutdownTimeoutMs?: number;
}

const START_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 90_000;
const POLL_MS = 50;

/**
 * Devuelve la conexión a un core sano de este `apiMajor` (y, con `uiKey`, que la reconozca), lanzándolo si
 * hace falta. Si el que corre tiene un `apiMajor` menor (pasa al actualizar la app) o no reconoce la llave, le pide
 * `system.shutdown({ drain: true })` y lanza el nuevo; si tiene uno mayor, el viejo es este cliente y falla sin tocarlo.
 * Varias llamadas concurrentes terminan con un solo core: los sobrantes salen solos al ver `core.lock` (ver
 * `packages/core/src/daemon/lock.ts`).
 */
export async function ensureCore(opts: EnsureCoreOptions): Promise<CoreConnection> {
  const { dataDir, origin } = opts;
  const apiMajor = opts.apiMajor ?? API_MAJOR;
  const fits = (core: CoreConnection) => core.health.apiMajor === apiMajor && (opts.uiKey === undefined || core.health.uiKey);
  // Una vuelta de más: otra app (de otro `apiMajor`) pudo haber lanzado su core entre nuestro apagado y nuestro lanzamiento.
  let foreign: CoreConnection | undefined;
  for (let round = 0; round < 2; round++) {
    const running = await connectToCore(dataDir, origin, opts.uiKey);
    if (running && fits(running)) return running;
    // Un cliente viejo (un `clanker mcp` que sigue vivo tras actualizar la app) no apaga un core más nuevo:
    // lo volvería a lanzar desde el bundle nuevo y lo apagaría en cada llamada.
    if (running && running.health.apiMajor > apiMajor) {
      throw new Error(
        `El core que corre en ${dataDir} tiene apiMajor ${running.health.apiMajor} y este cliente es más viejo (espera ${apiMajor}): ` +
          "no lo apago. Reinicia este proceso para usar la versión instalada (en una sesión de Claude, /mcp).",
      );
    }
    if (running) {
      await running.client.system.shutdown({ drain: true });
      await waitUntil(
        () => !isPidAlive(running.info.pid),
        opts.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS,
        `El core ${running.info.pid} (apiMajor ${running.health.apiMajor}, llave ${running.health.uiKey ? "reconocida" : "desconocida"}) no terminó de apagarse`,
      );
    }
    const launched = await launchCore(opts, (running ?? foreign)?.info.bootId);
    if (!launched.foreign || fits(launched.core)) return launched.core;
    foreign = launched.core;
  }
  throw new Error(
    `El core que quedó corriendo en ${dataDir} tiene apiMajor ${foreign?.health.apiMajor} y este cliente espera ${apiMajor}${opts.uiKey === undefined ? "" : " (con la llave de la app)"}: ` +
      "otra versión de la app lo vuelve a lanzar. Ciérrala o detén ese core.",
  );
}

/**
 * Lanza un core y espera a uno sano con otro `bootId`. `foreign`: el que contestó no es el que lanzamos
 * (nuestro proceso salió con 0 porque otra llamada, quizá de otra versión de la app, ya lo había
 * lanzado), así que nada garantiza que sea de nuestro `apiMajor`.
 */
async function launchCore(opts: EnsureCoreOptions, previousBootId?: string): Promise<{ core: CoreConnection; foreign: boolean }> {
  const { dataDir, origin } = opts;
  const disabled = coreDisabledError(dataDir);
  if (disabled) throw new Error(disabled);
  mkdirSync(dataDir, { recursive: true });
  const args = [opts.entry, "--data-dir", dataDir];
  if (opts.logDir) args.push("--log-dir", opts.logDir);
  if (opts.uiKey !== undefined) args.push("--ui-key-stdin");

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: [opts.uiKey === undefined ? "ignore" : "pipe", "ignore", "ignore"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  // Por stdin y no por env ni argv: cualquier proceso del usuario puede leer esos con `ps`; un pipe no.
  child.stdin?.on("error", () => {}); // Si el core ya murió, `exit` informa el motivo.
  if (opts.uiKey !== undefined) child.stdin?.end(hashUiKey(opts.uiKey));
  let launchError: Error | undefined;
  child.once("error", (error) => (launchError = error));
  child.once("exit", (code) => {
    // Código 0: ya había otro core (o lo estaba levantando una llamada concurrente) y este salió.
    if (code !== 0) launchError = new Error(`el core salió con código ${code}`);
  });
  child.unref();

  const timeoutMs = opts.timeoutMs ?? START_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (launchError) throw coreStartError(opts, launchError.message);
    const core = await connectToCore(dataDir, origin, opts.uiKey);
    if (core && core.info.bootId !== previousBootId) return { core, foreign: core.info.pid !== child.pid };
    await sleep(POLL_MS);
  }
  throw coreStartError(opts, `no respondió health en ${timeoutMs} ms`);
}

function coreStartError(opts: EnsureCoreOptions, reason: string): Error {
  const logDir = opts.logDir ?? logDirFor(opts.dataDir);
  return new Error(
    `No se pudo arrancar el core (${reason}). Mira ${path.join(logDir, "core.log")}.`,
  );
}

async function waitUntil(done: () => boolean, timeoutMs: number, failure: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`${failure} en ${timeoutMs} ms.`);
    await sleep(POLL_MS);
  }
}
