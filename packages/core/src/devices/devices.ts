import { createHash, randomInt } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { PAIRING_ALPHABET, PairRequest, type Device, type DeviceId, type Origin, type PairStatus, type PairTicket, type PendingPairing } from "@clanker/api";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { BadRequestError, NotFoundError, requireUiOrigin } from "../errors/domain";
import { newId } from "../store/conventions";
import { devicePairings, devices as devicesTable } from "../store/schema";
import type { Store } from "../store/store";

/** Cuánto vale un código de emparejamiento. */
export const PAIRING_TTL_MS = 10 * 60_000;
/** Solicitudes pendientes a la vez: `POST /pair` no pide credenciales, así que no se acumulan sin tope. */
export const MAX_PENDING_PAIRINGS = 5;
const LAST_SEEN_GRANULARITY_MS = 60_000;

export class PairingError extends BadRequestError {}
export class DeviceNotFoundError extends NotFoundError {}

export interface DevicesOptions {
  store: Store;
  /**
   * La carpeta donde `sudo clanker-pair <código>` deja un archivo vacío con el nombre del código. Solo cuenta un
   * archivo regular de `trustedUid` (root) que nadie más puede escribir, en una carpeta de `trustedUid` con el mismo
   * permiso: un agente, que corre con el usuario del core, no puede crear ninguno de los dos. Sin carpeta, un
   * emparejamiento solo se aprueba desde otro dispositivo (`approve`).
   */
  approvalsDir?: string;
  /** El dueño que vale para la carpeta y los archivos de aprobación; root por defecto. Los tests usan el suyo. */
  trustedUid?: number;
  now?: () => number;
}

export interface Devices {
  /** Abre una solicitud de emparejamiento. `PairingError` si la entrada es inválida o hay demasiadas pendientes. */
  request(input: unknown): PairTicket;
  /**
   * En qué va la solicitud `code` de la llave con hash `keyHash`. Si quedó aprobada por archivo, crea el dispositivo
   * aquí: quien consulta es el que espera. Un hash que no es el de la solicitud da `unknown`.
   */
  status(code: string, keyHash: string): PairStatus["status"];
  /** Aprueba la solicitud `code` desde un dispositivo ya emparejado (solo `ui`). */
  approve(code: string, origin: string): Device;
  /** El dispositivo de la llave `key` (la del `Authorization: Bearer`), o `undefined`. Actualiza `lastSeenAt` por minuto. */
  authenticate(key: string): Device | undefined;
  list(): Device[];
  pending(): PendingPairing[];
  /** Revoca el dispositivo `id`; `by` queda en el evento `device.revoked`. */
  revoke(id: DeviceId, by: Origin): void;
}

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

function newCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
  return code;
}

/** Emparejamiento y autenticación de dispositivos de un core en modo servidor (`@clanker/api` `devices.ts`, `docs/server.md`). */
export function createDevices(opts: DevicesOptions): Devices {
  const { store } = opts;
  const now = opts.now ?? Date.now;
  const trustedUid = opts.trustedUid ?? 0;

  const toDevice = (row: typeof devicesTable.$inferSelect): Device => ({
    id: row.id,
    name: row.name,
    approvedBy: row.approvedBy,
    scope: row.scope,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  });

  /** El archivo de `clanker-pair` para `code`, si es de confianza. */
  function approvedByFile(code: string): boolean {
    if (!opts.approvalsDir) return false;
    const trusted = (stats: Stats | undefined, kind: "file" | "dir") =>
      stats !== undefined &&
      (kind === "file" ? stats.isFile() : stats.isDirectory()) &&
      stats.uid === trustedUid &&
      (stats.mode & 0o022) === 0;
    const stat = (path: string) => {
      try {
        return lstatSync(path);
      } catch {
        return undefined;
      }
    };
    return trusted(stat(opts.approvalsDir), "dir") && trusted(stat(join(opts.approvalsDir, code)), "file");
  }

  /** Crea el dispositivo de la solicitud vigente `code` y la marca aprobada, en una tx. */
  function pair(code: string, approvedBy: Device["approvedBy"]): Device {
    return store.tx((tx) => {
      const pairing = tx.db.select().from(devicePairings).where(eq(devicePairings.code, code)).get();
      if (!pairing || pairing.deviceId !== null || pairing.expiresAt <= now()) {
        throw new PairingError(`No hay una solicitud de emparejamiento vigente con el código ${code}: pide uno nuevo desde el dispositivo.`);
      }
      const taken = tx.db.select().from(devicesTable).where(eq(devicesTable.keyHash, pairing.keyHash)).get();
      if (taken) throw new PairingError("Esa llave ya se usó para otro dispositivo: empareja de nuevo desde el dispositivo.");
      const row = { id: newId("dvc"), name: pairing.name, keyHash: pairing.keyHash, approvedBy, scope: pairing.scope, createdAt: now(), lastSeenAt: null, revokedAt: null };
      tx.db.insert(devicesTable).values(row).run();
      tx.db.update(devicePairings).set({ deviceId: row.id }).where(eq(devicePairings.code, code)).run();
      tx.emit({ type: "device.paired", origin: approvedBy === "app" ? "ui" : "core", payload: { deviceId: row.id, name: row.name, approvedBy, scope: row.scope } });
      console.info(`dispositivo emparejado: ${row.name} (${row.id}, aprobado por ${approvedBy})`);
      return toDevice(row);
    });
  }

  const pendingRows = () =>
    store.db
      .select()
      .from(devicePairings)
      .where(and(isNull(devicePairings.deviceId), gt(devicePairings.expiresAt, now())))
      .orderBy(desc(devicePairings.createdAt))
      .all();

  return {
    request(input) {
      const parsed = PairRequest.safeParse(input);
      if (!parsed.success) throw new PairingError(`Solicitud inválida: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      return store.tx((tx) => {
        const pending = tx.db
          .select()
          .from(devicePairings)
          .where(and(isNull(devicePairings.deviceId), gt(devicePairings.expiresAt, now())))
          .all();
        if (pending.length >= MAX_PENDING_PAIRINGS) {
          throw new PairingError(`Hay ${pending.length} emparejamientos esperando aprobación: espera a que venzan (10 minutos) o apruébalos.`);
        }
        const row = { code: newCode(), name: parsed.data.name, keyHash: parsed.data.keyHash, scope: parsed.data.scope, createdAt: now(), expiresAt: now() + PAIRING_TTL_MS, deviceId: null };
        tx.db.insert(devicePairings).values(row).run();
        tx.emit({ type: "device.pairing_requested", origin: "core", payload: { name: row.name, scope: row.scope } });
        return { code: row.code, expiresAt: row.expiresAt };
      });
    },

    status(code, keyHash) {
      const pairing = store.db.select().from(devicePairings).where(eq(devicePairings.code, code)).get();
      if (!pairing || pairing.keyHash !== keyHash) return "unknown";
      if (pairing.deviceId !== null) return "approved";
      if (pairing.expiresAt <= now()) return "expired";
      if (!approvedByFile(code)) return "pending";
      pair(code, "server");
      return "approved";
    },

    approve(code, origin) {
      requireUiOrigin(origin, "Un dispositivo nuevo se aprueba desde la app, o en el servidor con sudo clanker-pair.");
      return pair(code, "app");
    },

    authenticate(key) {
      const row = store.db.select().from(devicesTable).where(eq(devicesTable.keyHash, hashKey(key))).get();
      if (!row || row.revokedAt !== null) return undefined;
      const seen = Math.floor(now() / LAST_SEEN_GRANULARITY_MS) * LAST_SEEN_GRANULARITY_MS;
      if (row.lastSeenAt !== seen) {
        store.tx((tx) => tx.db.update(devicesTable).set({ lastSeenAt: seen }).where(eq(devicesTable.id, row.id)).run());
        row.lastSeenAt = seen;
      }
      return toDevice(row);
    },

    list() {
      return store.db.select().from(devicesTable).where(isNull(devicesTable.revokedAt)).orderBy(desc(devicesTable.createdAt)).all().map(toDevice);
    },

    pending() {
      return pendingRows().map(({ code, name, scope, createdAt, expiresAt }) => ({ code, name, scope, createdAt, expiresAt }));
    },

    revoke(id, by) {
      store.tx((tx) => {
        const row = tx.db.select().from(devicesTable).where(eq(devicesTable.id, id)).get();
        if (!row || row.revokedAt !== null) throw new DeviceNotFoundError(`No hay un dispositivo vigente ${id}.`);
        tx.db.update(devicesTable).set({ revokedAt: now() }).where(eq(devicesTable.id, id)).run();
        tx.emit({ type: "device.revoked", origin: by, payload: { deviceId: id, name: row.name } });
      });
      console.info(`dispositivo revocado: ${id}`);
    },
  };
}
