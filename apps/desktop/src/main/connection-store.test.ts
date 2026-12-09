import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createConnectionStore } from "./connection-store";
import type { KeyVault } from "./ui-key";

let dir: string;
beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), "clanker-connection-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Un "safeStorage" que invierte el texto: basta para ver que lo guardado no es la llave en claro.
const vault = (available = true): KeyVault => ({
  isEncryptionAvailable: () => available,
  encryptString: (text) => Buffer.from([...text].reverse().join("")),
  decryptString: (buf) => [...buf.toString()].reverse().join(""),
});

describe("createConnectionStore", () => {
  test("sin archivo es el core local", () => {
    expect(createConnectionStore(path.join(dir, "connection.json"), vault()).load()).toEqual({ mode: "local" });
  });

  test("guarda el servidor con la llave cifrada y en 0600, y la lee de vuelta", () => {
    const file = path.join(dir, "connection.json");
    const store = createConnectionStore(file, vault());
    store.save({ mode: "remote", url: "https://clanker.example.ts.net", name: "Mac", key: "llave-secreta" });

    expect(readFileSync(file, "utf8")).not.toContain("llave-secreta");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(store.load()).toEqual({ mode: "remote", url: "https://clanker.example.ts.net", name: "Mac", key: "llave-secreta" });

    store.save({ mode: "local" });
    expect(store.load()).toEqual({ mode: "local" });
  });

  test("sin cifrado no guarda la llave, y lo guardado ya no se usa", () => {
    const file = path.join(dir, "connection.json");
    expect(() => createConnectionStore(file, vault(false)).save({ mode: "remote", url: "https://x", name: "Mac", key: "k" })).toThrow(/cifrar/);
    createConnectionStore(file, vault()).save({ mode: "remote", url: "https://x", name: "Mac", key: "k" });
    expect(createConnectionStore(file, vault(false)).load()).toEqual({ mode: "local" });
  });
});
