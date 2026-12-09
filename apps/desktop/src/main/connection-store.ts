import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { KeyVault } from "./ui-key";

/** A qué core se conecta la app. `remote` guarda la llave del dispositivo, cifrada con la clave del SO. */
export type SavedTarget = { mode: "local" } | { mode: "remote"; url: string; name: string; key: string };

export interface ConnectionStore {
  load(): SavedTarget;
  /** Lanza si la llave no se puede guardar cifrada: nunca queda en claro en el disco. */
  save(target: SavedTarget): void;
}

/**
 * Guarda en `file` la conexión elegida. La llave del dispositivo vale como la llave de la app ante el core del
 * servidor, así que va cifrada con `safeStorage` como la de `ui-key.ts`; un archivo ilegible, o uno cuya llave ya no
 * se descifra (otra clave del SO), vuelve al core local.
 */
export function createConnectionStore(file: string, vault: KeyVault): ConnectionStore {
  return {
    load() {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown; url?: unknown; name?: unknown; key?: unknown };
        if (saved.mode !== "remote" || typeof saved.url !== "string" || typeof saved.name !== "string" || typeof saved.key !== "string") return { mode: "local" };
        if (!vault.isEncryptionAvailable()) return { mode: "local" };
        return { mode: "remote", url: saved.url, name: saved.name, key: vault.decryptString(Buffer.from(saved.key, "base64")) };
      } catch {
        return { mode: "local" };
      }
    },
    save(target) {
      if (target.mode === "local") {
        rmSync(file, { force: true });
        return;
      }
      if (!vault.isEncryptionAvailable()) throw new Error("Este sistema no puede cifrar la llave del dispositivo, así que no la guardo.");
      mkdirSync(path.dirname(file), { recursive: true });
      const key = vault.encryptString(target.key).toString("base64");
      writeFileSync(file, JSON.stringify({ mode: "remote", url: target.url, name: target.name, key }), { mode: 0o600 });
    },
  };
}
