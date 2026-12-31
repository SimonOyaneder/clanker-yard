import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createGitHubClient } from "./client";
import { publishScreenshots, readScreenshots, requiredScreenshots } from "./screenshots";

let cwd: string;
let dir: string;
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "demo-"));
  dir = join(cwd, ".clanker-run", "demo");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test("pide una demo por correo modificado o vista nueva", () => {
  const paths = ["a.vue", "b.vue", "mailer/a.html", "mailer/b.html", "logic.ts"];
  expect(requiredScreenshots({ added: "\\.vue$", changed: "^mailer/" }, paths, new Set(["a.vue", "mailer/a.html"]))).toEqual(paths.slice(1, 4));
});

test("rechaza symlinks y archivos truncados", () => {
  writeFileSync(join(cwd, "secret"), image);
  symlinkSync(join(cwd, "secret"), join(dir, "link.png"));
  expect(() => readScreenshots(cwd)).toThrow("sin enlaces");
  writeFileSync(join(dir, "bad.png"), image.subarray(0, 22));
  expect(() => readScreenshots(cwd)).toThrow("PNG completo");
});

function github(fetch: typeof globalThis.fetch) {
  return createGitHubClient({ tokens: { kind: "pat", token: async () => "demo" }, fetch });
}

test("sin imágenes no consulta GitHub; en un repo público nunca sube el PNG", async () => {
  const fetch = vi.fn(async () => Response.json({ private: false }));
  const client = github(fetch);
  expect(await publishScreenshots(client, "org", "web", cwd)).toBe("");
  expect(fetch).not.toHaveBeenCalled();
  writeFileSync(join(dir, "vista.png"), image);
  await expect(publishScreenshots(client, "org", "web", cwd)).rejects.toThrow("privado");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("primer commit huérfano y reintento sin duplicar; los enlaces apuntan al SHA privado", async () => {
  writeFileSync(join(dir, "01-vista.png"), image);
  const writes: unknown[] = [];
  let message = "";
  const client = github(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (body.message) message = body.message;
      return Response.json({ sha: "abc" });
    }
    if (url.includes("/git/ref/")) return message ? Response.json({ object: { sha: "abc" } }) : Response.json({}, { status: 404 });
    if (url.endsWith("/git/commits/abc")) return Response.json({ message });
    return Response.json({ private: true });
  });
  const publish = () => publishScreenshots(client, "org", "web", cwd);
  const result = await publish();
  expect(result).toContain("![vista](https://github.com/org/web/blob/abc/01-vista.png?raw=true)");
  expect(await publish()).toBe(result);
  expect(writes).toMatchObject([
    { encoding: "base64", content: image.toString("base64") },
    { tree: [{ path: "01-vista.png", sha: "abc" }] },
    { parents: [], tree: "abc", message: expect.stringContaining("[skip ci]") },
    { ref: "refs/heads/yard-previews", sha: "abc" },
  ]);
}, 15000);
