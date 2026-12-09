import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAskpass,
  createConnections,
  createFileSecrets,
  createGitRemote,
  createRepoCloner,
  createRepos,
  openStore,
  RepoCloneError,
  type Askpass,
  type Connections,
  type Store,
} from "@clanker/core";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { tempGitRepo, type TempGitRepo } from "./git";
import { startGitHttpServer } from "./git-http";

// Contra un servidor git HTTP local con Basic auth, como `git-remote.test.ts`: nunca GitHub ni tokens reales.
const TOKEN = "github_pat_CLONE-0123456789";
const ACCOUNT = "octocat";

let dataDir: string;
let store: Store;
let askpass: Askpass;
let connections: Connections;
let repo: TempGitRepo;
let server: Awaited<ReturnType<typeof startGitHttpServer>>;

beforeEach(async () => {
  // realpath: en macOS tmpdir() pasa por un symlink y el repo se registra con la ruta real.
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "clanker-clone-")));
  store = openStore({ path: ":memory:" });
  askpass = createAskpass();
  connections = createConnections({ store, secrets: createFileSecrets({ dir: join(dataDir, "secrets") }) });
  repo = tempGitRepo({ remote: true, branches: { "cla-9": [{ message: "feat: otra rama" }] } });
});

afterEach(async () => {
  await askpass.close();
  await server.close();
  repo.cleanup();
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function cloner(password = TOKEN) {
  server = await startGitHttpServer(repo.remoteDir!, { user: ACCOUNT, password });
  const repos = createRepos({ store });
  const remote = createGitRemote({ askpass, connections });
  const remoteOf = (name: string) => {
    const github = connections.list().find((c) => c.provider === "github");
    return github && { url: server.url, repo: name, account: github.account };
  };
  return { repos, clone: createRepoCloner({ repos, remote, remoteOf, dir: join(dataDir, "repos") }) };
}

const connect = () => connections.connect({ provider: "github", account: ACCOUNT, scopes: [], token: TOKEN }, "ui");

describe("repos.clone", () => {
  test("clona con la cuenta conectada, deja origin en GitHub sin el token y registra el repo", async () => {
    await connect();
    const { clone } = await cloner();

    const registered = await clone.clone("octocat/hello", "mcp");

    const path = join(dataDir, "repos", "octocat", "hello");
    expect(registered).toMatchObject({ name: "hello", path, remote: "octocat/hello", defaultBranch: "main" });
    expect(repo.git("-C", path, "remote", "get-url", "origin")).toBe("https://github.com/octocat/hello.git");
    expect(repo.git("-C", path, "rev-parse", "HEAD")).toBe(repo.git("rev-parse", "main"));
    expect(repo.git("-C", path, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(repo.git("-C", path, "branch", "-r")).toContain("origin/cla-9");
    expect(repo.git("-C", path, "config", "--list", "--local")).not.toContain(TOKEN);
    expect(server.authorizations.length).toBeGreaterThan(0);
  });

  test("no repite un repo registrado ni pisa una carpeta, y valida el nombre", async () => {
    await connect();
    const { clone } = await cloner();
    await clone.clone("octocat/hello", "ui");

    await expect(clone.clone("octocat/hello", "ui")).rejects.toThrow(/ya está registrado/);
    await expect(clone.clone("octocat", "ui")).rejects.toThrow(RepoCloneError);
  });

  test("sin cuenta de GitHub, o con un token que GitHub rechaza, falla sin dejar nada", async () => {
    const { clone } = await cloner("otro-token");
    await expect(clone.clone("octocat/hello", "ui")).rejects.toThrow(/Conecta una cuenta de GitHub/);

    await connect();
    await expect(clone.clone("octocat/hello", "ui")).rejects.toThrow(/rechazó el token/);
    const owner = join(dataDir, "repos", "octocat");
    expect(existsSync(owner) ? readdirSync(owner) : []).toEqual([]);
  });
});
