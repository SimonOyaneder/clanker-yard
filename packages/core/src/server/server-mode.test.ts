import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, newDeviceKey, pairingStatus, requestPairing } from "@clanker/api";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createConnections } from "../connections/connections";
import { createDevices, type Devices } from "../devices/devices";
import { createFileSecrets } from "../secrets/encrypted-file";
import { openStore, type Store } from "../store/store";
import { apiDeps, withPrs } from "../testing/router-deps";
import { createIssues } from "../tracker/issues";
import { startServer, type CoreServer } from "./server";

const PUBLIC = "https://clanker.example.ts.net";

let store: Store;
let dir: string;
let approvals: string;
let devices: Devices;
let server: CoreServer | undefined;

beforeEach(() => {
  store = openStore({ path: ":memory:" });
  dir = mkdtempSync(join(tmpdir(), "clanker-server-mode-"));
  approvals = join(dir, "pairing");
  mkdirSync(approvals);
  chmodSync(approvals, 0o755);
  devices = createDevices({ store, approvalsDir: approvals, trustedUid: process.getuid!() });
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(publicUrl: string | null = PUBLIC): Promise<CoreServer> {
  server = await startServer(withPrs({
    store,
    connections: createConnections({ store, secrets: createFileSecrets({ dir: join(dir, "secrets") }) }),
    issues: createIssues({ store }),
    ...apiDeps(store, dir),
    coreVersion: "1.2.3",
    dataDir: dir,
    onShutdown: vi.fn(),
    publicUrl: publicUrl ?? undefined,
    devices,
  }));
  return server;
}

const base = (core: CoreServer) => `http://127.0.0.1:${core.port}`;

/** Empareja un dispositivo de punta a punta: pide, aprueba con el archivo de `clanker-pair` y consulta. */
async function pairDevice(core: CoreServer, name = "Mac", scope: "app" | "mcp" = "app") {
  const { key, keyHash } = await newDeviceKey();
  const ticket = await requestPairing(base(core), { name, keyHash, scope });
  expect(await pairingStatus(base(core), ticket.code, keyHash)).toBe("pending");
  writeFileSync(join(approvals, ticket.code), "", { mode: 0o644 });
  expect(await pairingStatus(base(core), ticket.code, keyHash)).toBe("approved");
  return key;
}

/** Una request cruda: `fetch` no deja pisar el Host. */
function raw(core: CoreServer, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base(core)}${path}`, { method: "POST", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("modo servidor", () => {
  test("un dispositivo emparejado llama a la API como ui con su llave, y deja de poder al revocarlo", async () => {
    const core = await start();
    const key = await pairDevice(core);
    const client = createClient({ url: core.url, token: key, origin: "ui" });

    expect(await client.system.health()).toMatchObject({ uiKey: true });
    expect(await client.system.info()).toMatchObject({ publicUrl: PUBLIC });
    const [device] = await client.devices.list();
    expect(device).toMatchObject({ name: "Mac", approvedBy: "server" });

    await client.devices.revoke({ id: device!.id });
    await expect(client.system.health()).rejects.toThrow();
  });

  test("con el token de core.json no se puede ser ui ni aprobar, pero la CLI sí revoca", async () => {
    const core = await start();
    await pairDevice(core, "iPhone");
    const cli = createClient({ url: core.url, token: core.token, origin: "cli" });
    const mcp = createClient({ url: core.url, token: core.token, origin: "mcp" });
    const { keyHash } = await newDeviceKey();
    const ticket = await requestPairing(base(core), { name: "intruso", keyHash });

    await expect(cli.devices.approve({ code: ticket.code })).rejects.toThrow(/desde la app/);
    expect(await cli.devices.pending()).toMatchObject([{ code: ticket.code, name: "intruso" }]);
    const [iphone] = await cli.devices.list();
    await expect(mcp.devices.revoke({ id: iphone!.id })).rejects.toThrow(/desde la app o con la CLI/);
    await cli.devices.revoke({ id: iphone!.id });
    expect(await cli.devices.list()).toEqual([]);
  });

  test("un dispositivo emparejado aprueba a otro", async () => {
    const core = await start();
    const mac = createClient({ url: core.url, token: await pairDevice(core), origin: "ui" });
    const { key, keyHash } = await newDeviceKey();
    const ticket = await requestPairing(base(core), { name: "iPhone", keyHash });

    expect(await mac.devices.approve({ code: ticket.code })).toMatchObject({ name: "iPhone", approvedBy: "app" });
    expect(await pairingStatus(base(core), ticket.code, keyHash)).toBe("approved");
    expect(await createClient({ url: core.url, token: key, origin: "ui" }).system.health()).toMatchObject({ uiKey: true });
  });

  test("acepta el Host y el Origin de la URL pública y ninguno más", async () => {
    const core = await start();
    const key = await pairDevice(core);
    const headers = { authorization: `Bearer ${key}`, "x-clanker-origin": "ui", "content-type": "application/json" };

    expect(await raw(core, "/rpc/system/health", { ...headers, host: "clanker.example.ts.net", origin: PUBLIC })).toBe(200);
    expect(await raw(core, "/rpc/system/health", { ...headers, host: `127.0.0.1:${core.port}` })).toBe(200);
    expect(await raw(core, "/rpc/system/health", { ...headers, host: "otro.example.ts.net" })).toBe(403);
    expect(await raw(core, "/rpc/system/health", { ...headers, host: `127.0.0.1:${core.port}`, origin: "https://otro.example" })).toBe(403);
    expect(await raw(core, "/pair", { host: "otro.example.ts.net" })).toBe(403);
  });

  test("una llave solo para el MCP entra a /mcp como mcp y nunca a /rpc", async () => {
    const core = await start();
    const key = await pairDevice(core, "Claude Code", "mcp");

    await expect(createClient({ url: core.url, token: key, origin: "ui" }).system.health()).rejects.toThrow();
    await expect(createClient({ url: core.url, token: key, origin: "cli" }).system.health()).rejects.toThrow();
    expect(await raw(core, "/rpc/system/health", { authorization: `Bearer ${key}`, "x-clanker-origin": "cli", host: `127.0.0.1:${core.port}` })).toBe(403);

    const res = await fetch(`${base(core)}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("list_repos");
  });

  test("un core local no sirve /pair", async () => {
    const core = await start(null);
    const { keyHash } = await newDeviceKey();

    await expect(requestPairing(base(core), { name: "Mac", keyHash })).rejects.toThrow(/modo servidor/);
  });

  test("rechaza una solicitud inválida con su motivo", async () => {
    const core = await start();

    await expect(requestPairing(base(core), { name: "", keyHash: "x" })).rejects.toThrow(/Solicitud inválida/);
    const res = await fetch(`${base(core)}/pair`, { method: "POST", body: "no es json" });
    expect([res.status, await res.text()]).toEqual([400, "La solicitud debe ser JSON."]);
  });
});
