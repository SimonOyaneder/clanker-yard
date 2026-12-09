import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Origin, Repo } from "@clanker/api";
import { BadRequestError } from "../errors/domain";
import { git } from "../git/git";
import type { GitRemote } from "../git/remote";
import { githubUrl } from "../github/remote-config";
import type { RepoConfig, Repos } from "./repos";

export class RepoCloneError extends BadRequestError {}

const REMOTE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface RepoClonerOptions {
  repos: Pick<Repos, "byRemote" | "register">;
  remote: Pick<GitRemote, "fetch" | "defaultBranch">;
  /** La URL y la cuenta de GitHub de un `owner/name` (`githubRemote`). */
  remoteOf: (repo: string) => RepoConfig["remote"];
  /** Donde quedan los checkouts: `<dir>/<owner>/<name>`. */
  dir: string;
}

export interface RepoCloner {
  /**
   * Clona el repo `owner/name` de GitHub en `<dir>/<owner>/<name>` y lo registra (`repos.add`). Lo usa un core sin
   * checkouts propios, como uno en modo servidor (`docs/server.md`): el token de la cuenta conectada autentica por
   * `GitRemote` y nunca queda en el checkout, cuyo `origin` es la URL https pública. `RepoCloneError` si el repo ya
   * está registrado, ya hay algo en la carpeta, no hay cuenta de GitHub o GitHub rechaza el token.
   */
  clone(remote: string, by: Origin): Promise<Repo>;
}

export function createRepoCloner(opts: RepoClonerOptions): RepoCloner {
  return {
    async clone(remote, by) {
      if (!REMOTE.test(remote)) throw new RepoCloneError(`El repo debe ser owner/name de GitHub: ${remote}`);
      const known = opts.repos.byRemote(remote);
      if (known) throw new RepoCloneError(`${remote} ya está registrado como ${known.name} en ${known.path}.`);
      const target = opts.remoteOf(remote);
      if (!target) throw new RepoCloneError("Conecta una cuenta de GitHub antes de clonar un repo.");
      const [owner, name] = remote.split("/") as [string, string];
      const path = join(opts.dir, owner, name);
      if (existsSync(path)) throw new RepoCloneError(`Ya existe ${path}: regístralo con repos.add o bórralo.`);

      // Se arma al lado y se mueve al final: un clon a medias nunca queda donde se registraría.
      const tmp = `${path}.clone-${randomBytes(4).toString("hex")}`;
      mkdirSync(dirname(path), { recursive: true });
      try {
        await git(dirname(path), ["init", "--quiet", tmp]);
        const at = { cwd: tmp, url: target.url, account: target.account };
        const branch = await opts.remote.defaultBranch(at);
        if (branch === "unauthorized" || (await opts.remote.fetch(at)) === "unauthorized") {
          throw new RepoCloneError(`GitHub rechazó el token de ${target.account}: vuelve a conectar la cuenta.`);
        }
        await git(tmp, ["remote", "add", "origin", githubUrl(remote)]);
        // `origin/HEAD`, como deja `git clone`: de ahí sale la branch por defecto al registrar el repo.
        await git(tmp, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`]);
        await git(tmp, ["checkout", "--quiet", "-b", branch, `refs/remotes/origin/${branch}`]);
        await git(tmp, ["branch", "--quiet", `--set-upstream-to=origin/${branch}`]);
        renameSync(tmp, path);
      } catch (error) {
        rmSync(tmp, { recursive: true, force: true });
        throw error;
      }
      return opts.repos.register(path, name, by);
    },
  };
}
