import { DeviceId, type Device, type PendingPairing } from "@clanker/api";
import type { Command } from "./command";
import { formatTable } from "./format";

const when = (ms: number | null) => (ms === null ? "nunca" : new Date(ms).toISOString().slice(0, 16).replace("T", " "));

/** `clanker devices list`: los dispositivos emparejados con el core en modo servidor y las solicitudes pendientes (`docs/server.md`). */
export const devicesList: Command = {
  usage: "clanker devices list [--json]",
  async run(args, ctx) {
    const client = await ctx.client();
    const [devices, pending]: [Device[], PendingPairing[]] = await Promise.all([client.devices.list(), client.devices.pending()]);
    if (args.includes("--json")) return ctx.write(JSON.stringify({ devices, pending }, null, 2));
    if (devices.length === 0) ctx.write("Sin dispositivos emparejados. Empareja uno desde la app (Conexión al core) y apruébalo con sudo clanker-pair <código>.");
    else ctx.write(formatTable([["Id", "Nombre", "Alcance", "Aprobado por", "Creado (UTC)", "Última vez (UTC)"], ...devices.map((d) => [d.id, d.name, d.scope, d.approvedBy, when(d.createdAt), when(d.lastSeenAt)])]));
    if (pending.length > 0) {
      ctx.write("");
      ctx.write("Esperando aprobación (sudo clanker-pair <código>):");
      ctx.write(formatTable([["Código", "Nombre", "Alcance", "Vence (UTC)"], ...pending.map((p) => [p.code, p.name, p.scope, when(p.expiresAt)])]));
    }
  },
};

/** `clanker devices revoke <id>`: corta un dispositivo perdido desde el servidor. */
export const devicesRevoke: Command = {
  usage: "clanker devices revoke <dvc_...>",
  async run(args, ctx) {
    const id = DeviceId.safeParse(args[0]);
    if (!id.success || args.length !== 1) throw new Error(`Uso: ${this.usage}`);
    await (await ctx.client()).devices.revoke({ id: id.data });
    ctx.write(`Revocado ${id.data}: su llave ya no vale.`);
  },
};
