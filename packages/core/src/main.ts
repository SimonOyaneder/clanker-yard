// Entrada del proceso del core (`docs/design.html#d-data`, "Proceso del core"). Se empaqueta como
// `dist/main.js` (`npm run build -w @clanker/core`) y la app lo lanza con `ensureCore`.
import { fileURLToPath } from "node:url";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { coreDisabledError, logDirFor } from "@clanker/api/node";
import { runCore, type RunCoreOptions } from "./daemon/core";

const { values } = parseArgs({
  options: {
    "data-dir": { type: "string" },
    "log-dir": { type: "string" },
    "ui-key-stdin": { type: "boolean" },
    // Modo servidor (`docs/server.md`): los tres van juntos, salvo `--pairing-dir`, que es opcional.
    port: { type: "string" },
    "public-url": { type: "string" },
    "pairing-dir": { type: "string" },
  },
  strict: true,
});

const home = process.env.CLANKER_HOME;
const dataDir = values["data-dir"] ?? home;
if (!dataDir) {
  console.error("Falta --data-dir (o CLANKER_HOME): el core no adivina dónde guardar sus datos.");
  process.exit(2);
}

const disabled = coreDisabledError(dataDir);
if (disabled) {
  console.error(disabled);
  process.exit(3);
}

// El hash de la llave de la app llega por stdin (`ensureCore`), nunca por argv ni env, que otro proceso puede leer.
const uiKeyHash = values["ui-key-stdin"] ? (await text(process.stdin)).trim() : undefined;
if (uiKeyHash !== undefined && !/^[0-9a-f]{64}$/.test(uiKeyHash)) {
  console.error("--ui-key-stdin espera por stdin el SHA-256 de la llave de la app, en hex.");
  process.exit(2);
}

let server: RunCoreOptions["server"];
if (values.port !== undefined || values["public-url"] !== undefined) {
  const port = Number(values.port);
  const publicUrl = values["public-url"];
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || publicUrl === undefined || !/^https?:\/\/[^/]+\/?$/.test(publicUrl)) {
    console.error("El modo servidor pide --port <1-65535> y --public-url https://<host> (sin ruta).");
    process.exit(2);
  }
  server = {
    port,
    publicUrl: new URL(publicUrl).origin,
    pairingDir: values["pairing-dir"],
    webDir: fileURLToPath(new URL("../../ui/dist/web", import.meta.url)),
  };
}

const result = await runCore({
  server,
  uiKeyHash,
  dataDir,
  logDir: values["log-dir"] ?? logDirFor(dataDir),
  migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)),
  factoryPacksDir: fileURLToPath(new URL("../packs", import.meta.url)),
  isolated: home !== undefined,
});
if (result === "running") process.exit(0);
