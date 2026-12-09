import { API_MAJOR } from "@clanker/api";
import { describe, expect, test, vi } from "vitest";
import { createRemoteCore, remoteFailure } from "./remote-core";

const URL = "https://clanker.example.ts.net";
const healthy = { coreVersion: "1.2.3", apiMajor: API_MAJOR, schemaVersion: 52, bootId: "boot_1", activeRuns: 0, uiKey: true };

describe("createRemoteCore", () => {
  test("vivo con la llave del dispositivo como token y sin llave de la app", async () => {
    const core = createRemoteCore({ url: URL, key: "llave", health: () => Promise.resolve(healthy) });
    await core.start();

    expect(core.state()).toEqual({ status: "live", version: "1.2.3", bootId: "boot_1", endpoint: { base: URL, token: "llave" } });
    core.close();
  });

  test("avisa cada cambio y no repite el mismo core vivo", async () => {
    let next: () => Promise<typeof healthy> = () => Promise.resolve(healthy);
    const core = createRemoteCore({ url: URL, key: "llave", health: () => next() });
    const seen = vi.fn();
    core.onChange(seen);

    await core.start();
    await core.start();
    next = () => Promise.reject(new TypeError("fetch failed"));
    await core.start();

    expect(seen.mock.calls.map((call) => (call[0] as { status: string }).status)).toEqual(["live", "down"]);
    core.close();
  });

  test("otra versión mayor de la API o un core que no lo acepta como ui quedan caídos con el motivo", async () => {
    const old = createRemoteCore({ url: URL, key: "llave", health: () => Promise.resolve({ ...healthy, apiMajor: API_MAJOR - 1 }) });
    await old.start();
    expect(old.state()).toMatchObject({ status: "down", reason: expect.stringContaining(`usa la API ${API_MAJOR - 1}`) });

    const notUi = createRemoteCore({ url: URL, key: "llave", health: () => Promise.resolve({ ...healthy, uiKey: false }) });
    await notUi.start();
    expect(notUi.state()).toMatchObject({ status: "down", reason: expect.stringContaining("empareja de nuevo") });
    old.close();
    notUi.close();
  });
});

describe("remoteFailure", () => {
  test("distingue un dispositivo revocado, la red caída y un error del core", () => {
    expect(remoteFailure(URL, Object.assign(new Error("Unauthorized"), { status: 401 }))).toMatch(/se revocó/);
    expect(remoteFailure(URL, new TypeError("fetch failed"))).toMatch(/Tailscale/);
    expect(remoteFailure(URL, new Error("boom"))).toBe(`${URL} respondió con un error: boom`);
  });
});
