import * as z from "zod";
import { DeviceId } from "./domain";

/**
 * Dispositivos emparejados con un core en modo servidor (`docs/server.md`): la app de escritorio o una web
 * que hablan con el core por la red. Cada dispositivo genera su propia llave (32 bytes aleatorios) y el core
 * guarda solo su SHA-256. La llave va en `Authorization: Bearer` y vale como la llave de la app: quien la
 * tiene puede declararse `ui`.
 *
 * El emparejamiento parte en el dispositivo (`POST /pair` con un nombre y el hash de su llave, sin
 * autenticar) y lo aprueba una persona: en el servidor con `sudo clanker-pair <código>`, que deja un
 * archivo de root que un agente no puede escribir, o desde un dispositivo ya emparejado (`devices.approve`,
 * solo `ui`). Mientras tanto el dispositivo consulta `GET /pair/<código>`.
 */

/** 8 caracteres sin los que se confunden al dictarlos (0/O, 1/I/L). */
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PairingCode = z.string().regex(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/, "debe ser un código de emparejamiento de 8 caracteres");
export type PairingCode = z.infer<typeof PairingCode>;

const KeyHash = z.string().regex(/^[0-9a-f]{64}$/, "debe ser el SHA-256 de la llave, en hex");

/**
 * Qué puede hacer la llave: `app` vale como la llave de la app (una persona usando la app o la web); `mcp` solo sirve
 * para `/mcp`, siempre con origin `mcp` (un agente en otra máquina que usa el MCP del core), nunca para `/rpc`.
 */
export const DeviceScope = z.enum(["app", "mcp"]);
export type DeviceScope = z.infer<typeof DeviceScope>;

/** Un dispositivo que puede hablar con el core. */
export const Device = z.object({
  id: DeviceId,
  name: z.string(),
  /** Quién aprobó el emparejamiento: `server` (el archivo de `clanker-pair`) o `app` (otro dispositivo). */
  approvedBy: z.enum(["server", "app"]),
  scope: DeviceScope,
  /** ms epoch */
  createdAt: z.int().nonnegative(),
  /** La última request del dispositivo, redondeada al minuto; `null` si nunca llamó. */
  lastSeenAt: z.int().nonnegative().nullable(),
});
export type Device = z.infer<typeof Device>;

/** Una solicitud de emparejamiento que espera aprobación. */
export const PendingPairing = z.object({
  code: PairingCode,
  name: z.string(),
  scope: DeviceScope,
  /** ms epoch */
  createdAt: z.int().nonnegative(),
  expiresAt: z.int().nonnegative(),
});
export type PendingPairing = z.infer<typeof PendingPairing>;

/** El cuerpo de `POST /pair`. */
export const PairRequest = z.object({
  name: z.string().trim().min(1, "falta el nombre del dispositivo").max(60),
  keyHash: KeyHash,
  scope: DeviceScope.default("app"),
});
export type PairRequest = z.input<typeof PairRequest>;

/** La respuesta de `POST /pair`: el código que la persona aprueba y hasta cuándo vale. */
export const PairTicket = z.object({ code: PairingCode, expiresAt: z.int().nonnegative() });
export type PairTicket = z.infer<typeof PairTicket>;

/** `GET /pair/<código>?keyHash=...`. `unknown` también cubre un hash que no es el de la solicitud. */
export const PairStatus = z.object({ status: z.enum(["pending", "approved", "expired", "unknown"]) });
export type PairStatus = z.infer<typeof PairStatus>;

export const PAIR_PATH = "/pair";

/** Una llave nueva de dispositivo (base64url) y su SHA-256 en hex. Funciona en Node y en el navegador (WebCrypto). */
export async function newDeviceKey(): Promise<{ key: string; keyHash: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = base64url(bytes);
  return { key, keyHash: await sha256Hex(key) };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Normaliza la URL de un core en modo servidor: `https://host[:puerto]`, sin ruta ni barra final. Acepta
 * `host` solo (le pone `https://`). Lanza con un mensaje que se puede mostrar si no es una URL http(s).
 */
export function coreServerUrl(raw: string): string {
  const text = raw.trim();
  if (text === "") throw new Error("Falta la URL del servidor.");
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`No es una URL válida: ${text}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`La URL debe ser https: ${text}`);
  return url.origin;
}

/** Pide un emparejamiento al core de `baseUrl` (ver `coreServerUrl`). Lanza con el mensaje del core si lo rechaza. */
export async function requestPairing(baseUrl: string, request: PairRequest, fetchImpl: typeof fetch = fetch): Promise<PairTicket> {
  const res = await fetchImpl(`${baseUrl}${PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!res.ok) throw new Error(await failure(res, "pedir el emparejamiento"));
  return PairTicket.parse(await res.json());
}

/** En qué va un emparejamiento pedido con `requestPairing`. */
export async function pairingStatus(baseUrl: string, code: string, keyHash: string, fetchImpl: typeof fetch = fetch): Promise<PairStatus["status"]> {
  const res = await fetchImpl(`${baseUrl}${PAIR_PATH}/${encodeURIComponent(code)}?keyHash=${keyHash}`);
  if (!res.ok) throw new Error(await failure(res, "consultar el emparejamiento"));
  return PairStatus.parse(await res.json()).status;
}

async function failure(res: Response, what: string): Promise<string> {
  const body = (await res.text().catch(() => "")).trim();
  if (res.status === 404) return `No se pudo ${what}: el core no tiene el modo servidor encendido (${res.status}).`;
  return `No se pudo ${what}: ${body || `HTTP ${res.status}`}`;
}
