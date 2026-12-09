import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "clanker-update");
const exec = promisify(execFile);

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Ana",
  GIT_AUTHOR_EMAIL: "ana@example.com",
  GIT_COMMITTER_NAME: "Ana",
  GIT_COMMITTER_EMAIL: "ana@example.com",
};

// clanker-deploy de mentira: anota el commit y lo deja como desplegado, o falla si existe `<dir>/fail`.
const fakeDeploy = `#!/usr/bin/env bash
set -euo pipefail
rm -f "$1"
echo "$2" >> "$CLANKER_STATE_DIR/../calls"
[ -f "$CLANKER_STATE_DIR/../fail" ] && exit 1
echo "$2" > "$CLANKER_STATE_DIR/deployed"
`;

let dir: string;
let origin: string;
let state: string;
let server: Server | undefined;

function git(...args: string[]): string {
  return execFileSync("git", ["-C", origin, "-c", "commit.gpgsign=false", ...args], { env: gitEnv, encoding: "utf8" }).trim();
}

function commit(name: string): string {
  writeFileSync(join(origin, name), name);
  git("add", name);
  git("commit", "-qm", `feat: ${name}`);
  return git("rev-parse", "HEAD");
}

function writeConf(maxWaitHours = 6): void {
  writeFileSync(join(dir, "update.conf"), `REPO=${origin}\nBRANCH=main\nMAX_WAIT_HOURS=${maxWaitHours}\n`);
}

async function update(...args: string[]): Promise<string> {
  const { stdout } = await exec("bash", [script, ...args], {
    env: {
      ...process.env,
      CLANKER_UPDATE_CONF: join(dir, "update.conf"),
      CLANKER_STATE_DIR: state,
      CLANKER_DEPLOY: join(dir, "deploy"),
      CLANKER_DATA_DIR: join(dir, "data"),
    },
  });
  return stdout;
}

function deployed(): string | undefined {
  const file = join(state, "deployed");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

function calls(): string[] {
  const file = join(dir, "calls");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

// Un core que contesta `get_lanes` por el MCP con `active` corridas en dev, como el real (SSE y token en el header).
async function startCore(active: number): Promise<void> {
  server = createServer((req, res) => {
    if (req.url !== "/mcp" || req.headers.authorization !== "Bearer tok") {
      res.writeHead(401).end();
      return;
    }
    const lanes = { dev: { active, capacity: 2 }, maintenance: { active: 0, capacity: 1 } };
    const body = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(lanes) }] } };
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  writeFileSync(join(dir, "data", "core.json"), JSON.stringify({ pid: process.pid, port, token: "tok" }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clanker-update-"));
  origin = join(dir, "origin");
  state = join(dir, "state");
  mkdirSync(origin);
  mkdirSync(state);
  mkdirSync(join(dir, "data"));
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(dir, "deploy"), fakeDeploy, { mode: 0o755 });
  writeConf();
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("clanker-update", () => {
  it("despliega la punta cuando lo que corre está en su historia, y después no hace nada", async () => {
    const first = commit("a");
    const tip = commit("b");
    writeFileSync(join(state, "deployed"), `${first}\n`);

    expect(await update()).toContain(`Core actualizado a ${tip.slice(0, 7)}`);
    expect(calls()).toEqual([tip]);
    expect(deployed()).toBe(tip);

    expect(await update()).toBe("");
    expect(calls()).toEqual([tip]);
  });

  it("sin saber qué corre no despliega, salvo con --force", async () => {
    const tip = commit("a");

    expect(await update()).toContain("sudo clanker-update --force");
    expect(calls()).toEqual([]);

    await update("--force");
    expect(deployed()).toBe(tip);
  });

  it("no pisa una versión que no está en la historia de la branch", async () => {
    commit("a");
    const local = "1".repeat(40);
    writeFileSync(join(state, "deployed"), `${local}\n`);

    expect(await update()).toContain("no está en la historia de main");
    expect(calls()).toEqual([]);
    expect(deployed()).toBe(local);
  });

  it("no reintenta un build que falló hasta que llega otro commit", async () => {
    const first = commit("a");
    const broken = commit("b");
    writeFileSync(join(state, "deployed"), `${first}\n`);
    writeFileSync(join(dir, "fail"), "");

    await expect(update()).rejects.toMatchObject({ stdout: expect.stringContaining("sigue la versión anterior") });
    expect(await update()).toBe("");
    expect(calls()).toEqual([broken]);

    rmSync(join(dir, "fail"));
    const fixed = commit("c");
    await update();
    expect(calls()).toEqual([broken, fixed]);
    expect(deployed()).toBe(fixed);
  });

  it("espera a que terminen las corridas, y actualiza igual al pasar MAX_WAIT_HOURS", async () => {
    const first = commit("a");
    const tip = commit("b");
    writeFileSync(join(state, "deployed"), `${first}\n`);
    await startCore(1);

    expect(await update()).toContain("Hay corridas activas (1)");
    expect(calls()).toEqual([]);

    writeConf(0);
    expect(await update()).toContain("actualizo a");
    expect(deployed()).toBe(tip);
  });

  it("actualiza de inmediato con el core vivo y sin corridas", async () => {
    const first = commit("a");
    const tip = commit("b");
    writeFileSync(join(state, "deployed"), `${first}\n`);
    await startCore(0);

    await update();
    expect(deployed()).toBe(tip);
  });
});
