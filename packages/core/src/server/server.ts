import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ClientOrigin, PAIR_PATH, UI_KEY_HEADER } from "@clanker/api";
import { hashUiKey } from "@clanker/api/node";
import { ORPCError, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/node";
import { createDevices, type Devices } from "../devices/devices";
import { BadRequestError } from "../errors/domain";
import { newId } from "../store/conventions";
import { createMcpHandler } from "../mcp/server";
import { createDevRouter, type DevTools } from "./dev-router";
import { createRouter, type CoreContext, type CoreRouter, type RouterDeps } from "./router";
import { createWeb } from "./web";

/** Lo que el router necesita (salvo `bootId` y `startedAt`, que pone el servidor) más lo propio del servidor. */
export interface StartServerOptions extends Omit<RouterDeps, "bootId" | "startedAt"> {
  /** Identifica a este arranque; por defecto uno nuevo. Quien arma los módulos que lo necesitan (Flows) lo fija antes. */
  bootId?: string;
  /** Origins de navegador que pueden llamar a la API (la ventana de la app). Cualquier otro Origin se rechaza. */
  allowedOrigins?: readonly string[];
  /**
   * SHA-256 (hex) de la llave de la app. Sin ella, o con otra, ninguna llamada puede declararse `ui`:
   * `x-clanker-origin` lo escribe quien llama y el token está en `core.json`, así que solo la llave
   * (que `core.json` no tiene) distingue a la app de un agente.
   */
  uiKeyHash?: string;
  /** Monta el router `dev` y sus tools MCP (`DevTools`). Sin él un core nunca los sirve. */
  dev?: DevTools;
  /** Puerto fijo en 127.0.0.1; por defecto uno libre. El modo servidor lo fija para que `tailscale serve` lo encuentre. */
  port?: number;
  /** Build de la UI; solo se sirve cuando el core tiene una URL pública HTTPS. */
  webDir?: string;
}

export interface CoreServer {
  /** Endpoint `/rpc`, el `url` de `createClient`. El MCP (Streamable HTTP) está en `/mcp` del mismo puerto, con el mismo token. */
  url: string;
  port: number;
  /** 32 bytes aleatorios por arranque, en base64url. Va en `Authorization: Bearer`. */
  token: string;
  bootId: string;
  router: CoreRouter;
  /** Corta los streams abiertos y deja de escuchar. */
  close(): Promise<void>;
}

/** oRPC rechaza una entrada inválida con "Input validation failed" y deja la causa en `data.issues`; el CLI solo imprime el mensaje. */
function explainInputValidation(error: unknown): unknown {
  if (!(error instanceof ORPCError) || error.code !== "BAD_REQUEST" || error.message !== "Input validation failed") return error;
  const issues: unknown = (error.data as { issues?: unknown } | undefined)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return error;
  const lines = issues.map((issue: { message?: string; path?: PropertyKey[] }) => {
    const path = (issue.path ?? []).map(String).join(".");
    return `${path === "" ? "" : `${path}: `}${issue.message ?? "inválido"}`;
  });
  return new ORPCError("BAD_REQUEST", { message: `Entrada inválida: ${lines.join("; ")}`, data: error.data, cause: error });
}

/**
 * Sirve la API por HTTP en 127.0.0.1 con puerto aleatorio (o `port`): `/rpc` (oRPC) y `/mcp` (MCP). Antes de
 * cualquiera, cada request debe traer el token (o la llave de un dispositivo emparejado) y su Host y su Origin
 * deben ser los esperados (contra DNS rebinding: una página ajena que apunte su dominio a 127.0.0.1 manda otro
 * Host u Origin). `/rpc` además pide un `x-clanker-origin` válido, y `ui` solo con la llave de la app
 * (`uiKeyHash`) o de un dispositivo; `/mcp` es siempre origin `mcp`. Con `publicUrl` (modo servidor, `docs/server.md`)
 * vale también el Host y el Origin de esa URL y se sirve `/pair` sin credenciales para emparejar dispositivos.
 */
export async function startServer(opts: StartServerOptions): Promise<CoreServer> {
  const token = randomBytes(32).toString("base64url");
  const bootId = opts.bootId ?? newId("boot");
  const publicUrl = opts.publicUrl === undefined ? undefined : new URL(opts.publicUrl);
  const allowedOrigins = new Set([...(opts.allowedOrigins ?? []), ...(publicUrl ? [publicUrl.origin] : [])]);
  const devices = opts.devices ?? createDevices({ store: opts.store });
  const web = opts.webDir !== undefined && publicUrl?.protocol === "https:" ? createWeb(opts.webDir, publicUrl, devices) : undefined;
  const router = createRouter({ ...opts, devices, bootId, startedAt: Date.now() });
  const served = opts.dev ? { ...router, dev: createDevRouter({ flows: opts.flows, dev: opts.dev }) } : router;
  const mcp = createMcpHandler(served, opts.coreVersion, { dev: opts.dev !== undefined });
  const handler = new RPCHandler(served, {
    interceptors: [
      onError((error) => {
        if (!(error instanceof ORPCError)) console.error(error);
      }),
      async ({ next }) => {
        try {
          return await next();
        } catch (error) {
          throw explainInputValidation(error);
        }
      },
    ],
  });

  const server = createServer(async (req, res) => {
    const local = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const hosts = new Set([local, ...(publicUrl ? [publicUrl.host] : [])]);
    const pathname = new URL(req.url ?? "/", `http://${local}`).pathname;
    const place = checkPlace(req, { hosts, allowedOrigins });
    if (place) return reject(res, place);
    if (pathname === PAIR_PATH || pathname.startsWith(`${PAIR_PATH}/`)) {
      if (!publicUrl) return reject(res, { status: 404, message: "Este core no tiene el modo servidor encendido (--public-url)." });
      return servePairing(req, res, pathname, devices);
    }
    if (web && await web.serve(req, res, pathname)) return;
    const auth = authenticate(req, token, devices) ?? (web?.authenticate(req, pathname) ? "device" : undefined);
    if (auth === undefined) {
      return reject(res, { status: 401, message: "Falta el token: envía Authorization: Bearer <token> (está en core.json) o la llave de un dispositivo emparejado." });
    }
    if (pathname === "/mcp") return mcp(req, res);
    if (auth === "mcp-device") {
      return reject(res, { status: 403, message: "Esta llave es solo para el MCP (/mcp): empareja la app con una llave propia." });
    }

    const origin = ClientOrigin.safeParse(req.headers["x-clanker-origin"]);
    if (!origin.success) {
      return reject(res, { status: 400, message: "Falta x-clanker-origin: debe ser ui, cli o mcp." });
    }
    // La llave de un dispositivo emparejado vale como la llave de la app: lo aprobó una persona.
    const uiKey = auth === "device" || hasUiKey(req.headers[UI_KEY_HEADER], opts.uiKeyHash);
    if (origin.data === "ui" && !uiKey) {
      return reject(res, { status: 403, message: "El origin ui exige la llave de la app: solo la app puede declararse ui; usa cli o mcp." });
    }
    const { matched } = await handler.handle(req, res, { prefix: "/rpc", context: { origin: origin.data, uiKey } satisfies CoreContext });
    if (!matched) res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/rpc`,
    port,
    token,
    bootId,
    router,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function reject(res: ServerResponse, { status, message }: Rejection): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(message);
}

interface Rejection {
  status: number;
  message: string;
}

/**
 * El rechazo si el Host o el Origin no son los esperados (contra DNS rebinding), o `undefined`. En modo servidor
 * vale también el Host de la URL pública, por si el proxy lo conserva.
 */
function checkPlace(req: IncomingMessage, expected: { hosts: ReadonlySet<string>; allowedOrigins: ReadonlySet<string> }): Rejection | undefined {
  if (req.headers.host === undefined || !expected.hosts.has(req.headers.host)) {
    return { status: 403, message: `Host no permitido: se esperaba ${[...expected.hosts].join(" o ")}.` };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !expected.allowedOrigins.has(origin)) {
    return { status: 403, message: `Origin no permitido: ${origin}.` };
  }
}

/**
 * Quién llama: con el token del arranque (`core.json`), con la llave de un dispositivo (`device`, o `mcp-device` si
 * solo vale para el MCP), o nadie (`undefined`).
 */
function authenticate(req: IncomingMessage, token: string, devices: Devices): "token" | "device" | "mcp-device" | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  const given = header.slice("Bearer ".length);
  if (sameSecret(given, token)) return "token";
  const device = devices.authenticate(given);
  if (device) return device.scope === "mcp" ? "mcp-device" : "device";
}

const MAX_PAIR_BODY = 4_096;

/** `POST /pair` y `GET /pair/<código>?keyHash=...` (`devices/devices.ts`): sin credenciales, pero con el Host y el Origin ya revisados. */
async function servePairing(req: IncomingMessage, res: ServerResponse, pathname: string, devices: Devices): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };
  try {
    if (req.method === "POST" && pathname === PAIR_PATH) {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_PAIR_BODY) return reject(res, { status: 413, message: "La solicitud es demasiado grande." });
        chunks.push(chunk);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reject(res, { status: 400, message: "La solicitud debe ser JSON." });
      }
      return json(201, devices.request(body));
    }
    const code = pathname.slice(PAIR_PATH.length + 1);
    if (req.method === "GET" && code !== "" && !code.includes("/")) {
      const keyHash = new URL(req.url ?? "/", "http://x").searchParams.get("keyHash") ?? "";
      return json(200, { status: devices.status(code, keyHash) });
    }
    return reject(res, { status: 404, message: "Ruta de emparejamiento desconocida." });
  } catch (error) {
    if (error instanceof BadRequestError) return reject(res, { status: 400, message: error.message });
    console.error(error);
    return reject(res, { status: 500, message: "Error interno del core." });
  }
}

function hasUiKey(header: string | string[] | undefined, expectedHash: string | undefined): boolean {
  if (expectedHash === undefined || typeof header !== "string") return false;
  const given = Buffer.from(hashUiKey(header));
  const wanted = Buffer.from(expectedHash);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function sameSecret(given: string, wanted: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}
