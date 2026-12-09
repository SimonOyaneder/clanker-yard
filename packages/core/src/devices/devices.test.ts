import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newDeviceKey } from "@clanker/api";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { UiOnlyError } from "../errors/domain";
import { openStore, type Store } from "../store/store";
import { createDevices, DeviceNotFoundError, MAX_PENDING_PAIRINGS, PAIRING_TTL_MS, PairingError, type Devices } from "./devices";

let store: Store;
let dir: string;
let approvals: string;
let clock: number;
let devices: Devices;

beforeEach(() => {
  store = openStore({ path: ":memory:" });
  dir = mkdtempSync(join(tmpdir(), "clanker-devices-"));
  approvals = join(dir, "pairing");
  mkdirSync(approvals, { mode: 0o755 });
  chmodSync(approvals, 0o755);
  clock = Date.UTC(2026, 11, 9, 12);
  devices = createDevices({ store, approvalsDir: approvals, trustedUid: process.getuid!(), now: () => clock });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Lo que haría `sudo clanker-pair <código>`, con el usuario del test como "root". */
function approveByFile(code: string, mode = 0o644): void {
  writeFileSync(join(approvals, code), "", { mode });
  chmodSync(join(approvals, code), mode);
}

async function requested(name = "Mac de Ana") {
  const { key, keyHash } = await newDeviceKey();
  return { key, keyHash, ticket: devices.request({ name, keyHash }) };
}

describe("emparejar", () => {
  test("una solicitud queda pendiente y se aprueba con el archivo de clanker-pair", async () => {
    const { key, keyHash, ticket } = await requested();

    expect(ticket).toEqual({ code: expect.stringMatching(/^[A-Z2-9]{8}$/), expiresAt: clock + PAIRING_TTL_MS });
    expect(devices.pending()).toEqual([{ code: ticket.code, name: "Mac de Ana", scope: "app", createdAt: clock, expiresAt: ticket.expiresAt }]);
    expect(devices.status(ticket.code, keyHash)).toBe("pending");
    expect(devices.authenticate(key)).toBeUndefined();

    approveByFile(ticket.code);

    expect(devices.status(ticket.code, keyHash)).toBe("approved");
    expect(devices.authenticate(key)).toMatchObject({ name: "Mac de Ana", approvedBy: "server" });
    expect(devices.pending()).toEqual([]);
    expect(devices.status(ticket.code, keyHash)).toBe("approved");
    expect(devices.list()).toHaveLength(1);
  });

  test("un archivo que otros pueden escribir, o en una carpeta así, no aprueba", async () => {
    const { keyHash, ticket } = await requested();
    approveByFile(ticket.code, 0o666);
    expect(devices.status(ticket.code, keyHash)).toBe("pending");

    approveByFile(ticket.code, 0o644);
    chmodSync(approvals, 0o777);
    expect(devices.status(ticket.code, keyHash)).toBe("pending");

    chmodSync(approvals, 0o755);
    expect(devices.status(ticket.code, keyHash)).toBe("approved");
  });

  test("un archivo de otro dueño no aprueba", async () => {
    const strict = createDevices({ store, approvalsDir: approvals, trustedUid: 0, now: () => clock });
    const { keyHash } = await newDeviceKey();
    const ticket = strict.request({ name: "teléfono", keyHash });
    approveByFile(ticket.code);

    expect(strict.status(ticket.code, keyHash)).toBe("pending");
  });

  test("el estado solo se le da a quien tiene el hash de la llave de la solicitud", async () => {
    const { ticket } = await requested();
    const other = await newDeviceKey();
    approveByFile(ticket.code);

    expect(devices.status(ticket.code, other.keyHash)).toBe("unknown");
    expect(devices.status("ZZZZZZZZ", other.keyHash)).toBe("unknown");
    expect(devices.list()).toEqual([]);
  });

  test("un código vencido no se aprueba", async () => {
    const { keyHash, ticket } = await requested();
    clock += PAIRING_TTL_MS;
    approveByFile(ticket.code);

    expect(devices.status(ticket.code, keyHash)).toBe("expired");
    expect(() => devices.approve(ticket.code, "ui")).toThrow(PairingError);
    expect(devices.pending()).toEqual([]);
  });

  test("una solicitud para el MCP queda con ese alcance", async () => {
    const { key, keyHash } = await newDeviceKey();
    const ticket = devices.request({ name: "Claude Code", keyHash, scope: "mcp" });
    expect(devices.pending()).toMatchObject([{ code: ticket.code, scope: "mcp" }]);
    expect(() => devices.request({ name: "x", keyHash, scope: "root" })).toThrow(PairingError);

    approveByFile(ticket.code);
    expect(devices.status(ticket.code, keyHash)).toBe("approved");
    expect(devices.authenticate(key)).toMatchObject({ name: "Claude Code", scope: "mcp" });
  });

  test("aprobar desde otro dispositivo es solo de la app", async () => {
    const { key, keyHash, ticket } = await requested("iPhone");

    expect(() => devices.approve(ticket.code, "cli")).toThrow(UiOnlyError);
    expect(() => devices.approve(ticket.code, "mcp")).toThrow(UiOnlyError);
    expect(devices.approve(ticket.code, "ui")).toMatchObject({ name: "iPhone", approvedBy: "app" });
    expect(devices.status(ticket.code, keyHash)).toBe("approved");
    expect(devices.authenticate(key)?.name).toBe("iPhone");
    expect(() => devices.approve(ticket.code, "ui")).toThrow(PairingError);
  });

  test("valida la solicitud y limita las pendientes", async () => {
    expect(() => devices.request({ name: "", keyHash: "a".repeat(64) })).toThrow(PairingError);
    expect(() => devices.request({ name: "x", keyHash: "no-es-hash" })).toThrow(PairingError);

    for (let i = 0; i < MAX_PENDING_PAIRINGS; i++) await requested(`d${i}`);
    await expect(requested()).rejects.toThrow(PairingError);

    clock += PAIRING_TTL_MS;
    await expect(requested()).resolves.toBeDefined();
  });
});

describe("dispositivos", () => {
  async function paired(name = "Mac") {
    const r = await requested(name);
    devices.approve(r.ticket.code, "ui");
    return r;
  }

  test("lastSeenAt avanza por minuto", async () => {
    const { key } = await paired();
    expect(devices.authenticate(key)?.lastSeenAt).toBe(clock);
    clock += 30_000;
    expect(devices.authenticate(key)?.lastSeenAt).toBe(clock - 30_000);
    clock += 30_000;
    expect(devices.authenticate(key)?.lastSeenAt).toBe(clock);
  });

  test("revocar corta la llave y saca al dispositivo de la lista", async () => {
    const { key } = await paired("Mac");
    await paired("iPhone");
    const mac = devices.list().find((d) => d.name === "Mac")!;

    devices.revoke(mac.id, "cli");

    expect(devices.authenticate(key)).toBeUndefined();
    expect(devices.list().map((d) => d.name)).toEqual(["iPhone"]);
    expect(() => devices.revoke(mac.id, "cli")).toThrow(DeviceNotFoundError);
    // Los eventos nunca llevan la llave ni su hash: solo quién y qué dispositivo.
    expect(store.events.since(0).filter((e) => e.type.startsWith("device.")).map((e) => [e.type, e.origin, e.payload])).toEqual([
      ["device.pairing_requested", "core", { name: "Mac", scope: "app" }],
      ["device.paired", "ui", { deviceId: mac.id, name: "Mac", approvedBy: "app", scope: "app" }],
      ["device.pairing_requested", "core", { name: "iPhone", scope: "app" }],
      ["device.paired", "ui", { deviceId: expect.stringMatching(/^dvc_/), name: "iPhone", approvedBy: "app", scope: "app" }],
      ["device.revoked", "cli", { deviceId: mac.id, name: "Mac" }],
    ]);
  });
});
