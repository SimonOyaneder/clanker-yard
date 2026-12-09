// Empareja un cliente MCP (por ejemplo Claude Code en este computador) con un core en modo servidor (docs/server.md).
// Uso: node scripts/server/pair-mcp.ts https://<máquina>.<tailnet>.ts.net [nombre]
// Pide una llave de alcance `mcp` (solo /mcp, como un agente), espera que la apruebes en la app (Ajustes > Dispositivos)
// o con `sudo clanker-pair <código>`, y la deja en ~/.config/clanker/mcp-<host>.key (0600).
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [rawUrl, name = "Claude Code"] = process.argv.slice(2);
if (!rawUrl) {
  console.error("Uso: node scripts/server/pair-mcp.ts https://<máquina>.<tailnet>.ts.net [nombre]");
  process.exit(2);
}
const base = new URL(/^https?:\/\//.test(rawUrl) ? rawUrl : `https://${rawUrl}`).origin;

const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const keyHash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).toString("hex");

const res = await fetch(`${base}/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, keyHash, scope: "mcp" }) });
if (!res.ok) {
  console.error(`No se pudo pedir el emparejamiento: ${res.status} ${await res.text()}`);
  process.exit(1);
}
const { code } = (await res.json()) as { code: string };
console.log(`Código ${code}: apruébalo en la app (Ajustes > Dispositivos) o en el servidor con sudo clanker-pair ${code}`);

for (;;) {
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const poll = await fetch(`${base}/pair/${code}?keyHash=${keyHash}`);
  const { status } = (await poll.json()) as { status: string };
  if (status === "approved") break;
  if (status !== "pending") {
    console.error(`El emparejamiento terminó en ${status}: pide uno nuevo.`);
    process.exit(1);
  }
}

const dir = join(homedir(), ".config", "clanker");
const file = join(dir, `mcp-${new URL(base).hostname}.key`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(file, key, { mode: 0o600 });
console.log(`Aprobado. Llave en ${file}. Para Claude Code:`);
console.log(`claude mcp add --scope user --transport http clanker-server ${base}/mcp --header "Authorization: Bearer $(cat ${file})"`);
