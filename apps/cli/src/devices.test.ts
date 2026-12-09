import type { Client, Device, PendingPairing } from "@clanker/api";
import { describe, expect, test, vi } from "vitest";
import type { CliContext } from "./command";
import { devicesList, devicesRevoke } from "./devices";

const mac: Device = { id: "dvc_00000000000000000000000001", name: "Mac", approvedBy: "server", scope: "app", createdAt: Date.UTC(2026, 11, 9, 14, 0), lastSeenAt: null };
const pending: PendingPairing = { code: "ABCD2345", name: "iPhone", scope: "mcp", createdAt: Date.UTC(2026, 11, 9, 14, 0), expiresAt: Date.UTC(2026, 11, 9, 14, 10) };

function ctx(client: Record<string, unknown>) {
  const out: string[] = [];
  const context: CliContext = {
    client: () => Promise.resolve(client as Client),
    mcpEndpoint: () => Promise.reject(new Error("no")),
    write: (line) => out.push(line),
    readFile: () => "",
    sleep: () => Promise.resolve(),
    signal: new AbortController().signal,
  };
  return { context, out };
}

describe("clanker devices", () => {
  test("list muestra los dispositivos y las solicitudes que esperan aprobación", async () => {
    const { context, out } = ctx({ devices: { list: () => Promise.resolve([mac]), pending: () => Promise.resolve([pending]) } });
    await devicesList.run([], context);

    expect(out.join("\n")).toBe(
      [
        "Id                              Nombre  Alcance  Aprobado por  Creado (UTC)      Última vez (UTC)",
        "dvc_00000000000000000000000001  Mac     app      server        2026-12-09 14:00  nunca",
        "",
        "Esperando aprobación (sudo clanker-pair <código>):",
        "Código    Nombre  Alcance  Vence (UTC)",
        "ABCD2345  iPhone  mcp      2026-12-09 14:10",
      ].join("\n"),
    );
  });

  test("list sin dispositivos dice cómo emparejar uno", async () => {
    const { context, out } = ctx({ devices: { list: () => Promise.resolve([]), pending: () => Promise.resolve([]) } });
    await devicesList.run([], context);
    expect(out).toEqual([expect.stringContaining("sudo clanker-pair")]);
  });

  test("revoke valida el id y lo revoca", async () => {
    const revoke = vi.fn(() => Promise.resolve());
    const { context, out } = ctx({ devices: { revoke } });

    await expect(devicesRevoke.run(["mac"], context)).rejects.toThrow("Uso: clanker devices revoke");
    await devicesRevoke.run([mac.id], context);
    expect(revoke).toHaveBeenCalledWith({ id: mac.id });
    expect(out).toEqual([`Revocado ${mac.id}: su llave ya no vale.`]);
  });
});
