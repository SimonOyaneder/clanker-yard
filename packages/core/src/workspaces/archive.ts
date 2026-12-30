import type { RepoId, Worktree, WorktreeRemoval, WorkspaceId } from "@clanker/api";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { git, isAncestor, tryGit } from "../git/git";
import { pullRequests, repos, workspaces } from "../store/schema";
import type { Store } from "../store/store";
import { rebaseInProgress } from "./rebase";
import type { RepoConfig } from "../repos/repos";
import { prsOfBranch } from "../github/pr-rows";
import { landedCommit } from "../github/landed";

/**
 * Cuánto vive un worktree archivado cuyo PR se cerró sin mergear antes de borrarse: se puede reabrir. Uno cuyo PR se
 * mergeó se borra en la primera pasada (`docs/design.html#d-ops`, estados del worktree; desvío: el diseño dice 7 días
 * para los dos).
 */
export const ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const REMOTE = "origin";
const WORKTREE_LOCK_REASON = "clanker-yard";
const exec = promisify(execFile);

/** Tamaño asignado, incluidos los archivos ignorados. Una medición fallida no impide listar. */
async function diskBytes(path: string): Promise<number | null> {
  try {
    const { stdout } = await exec("/usr/bin/du", ["-sk", path], { timeout: 10_000 });
    const bytes = Number(stdout.split(/\s+/)[0]) * 1024;
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

type Row = typeof workspaces.$inferSelect;

export interface CleanupResult {
  /** Libres sin PR vencidos o con todos sus PRs terminados. */
  archived: number;
  /** `archived` que volvieron a `idle` porque su PR se reabrió. */
  reopened: number;
  /** Archivados que se borraron (worktree, branch local y fila): su PR se mergeó o pasaron los 7 días. */
  removed: number;
  /** Archivados por borrar que se conservan porque les queda algo sin pushear. */
  kept: number;
}

/** Cuántos worktrees revisa `list` en git a la vez. */
const LIST_CONCURRENCY = 8;

export interface ArchiveDeps {
  store: Store;
  repoConfig: (repoId: RepoId) => RepoConfig;
  now: () => number;
  /** El mutex del repo: `worktree remove` toca refs compartidas. */
  withRepoLock: <T>(repoId: RepoId, fn: () => Promise<T>) => Promise<T>;
}

/**
 * El ciclo de vida de un worktree cuyo PR terminó. Solo toca filas `idle` y `archived` sin dueña: lo que
 * una corrida tiene (también estacionada) nunca se archiva ni se borra; cuando lo suelte, la próxima
 * pasada lo archiva.
 */
export function createArchive({ store, repoConfig, now, withRepoLock }: ArchiveDeps) {
  const pullsOf = (db: Store["db"], { repoId, branch }: Row) => prsOfBranch(db, repoId, branch);

  /** Un PR abierto (o local, que aún no se publica) manda: si hay uno, el worktree sigue vivo aunque otro PR de la misma branch se haya cerrado. */
  const hasOpenPull = (pulls: { state: string }[]) => pulls.some((p) => p.state === "open" || p.state === "local");

  /** `idle` <-> `archived` según el estado de los PRs de su branch. Una sola transacción: nadie lo toma a la mitad. */
  function reconcile(): Pick<CleanupResult, "archived" | "reopened"> {
    return store.tx(({ db }) => {
      let archived = 0;
      let reopened = 0;
      const free = isNull(workspaces.holderRunId);
      for (const row of db.select().from(workspaces).where(and(eq(workspaces.state, "idle"), free)).all()) {
        const pulls = pullsOf(db, row);
        if (hasOpenPull(pulls)) continue;
        const withoutPr = pulls.length === 0;
        if (withoutPr) {
          // Los worktrees anteriores a la migración tienen una semana completa desde la primera pasada.
          if (row.idleSince === null) {
            db.update(workspaces).set({ idleSince: now() }).where(eq(workspaces.id, row.id)).run();
            continue;
          }
          if (row.idleSince > now() - ARCHIVE_TTL_MS) continue;
        }
        db.update(workspaces).set({ state: "archived", archivedAt: withoutPr ? row.idleSince : now(), idleSince: null }).where(eq(workspaces.id, row.id)).run();
        archived++;
      }
      for (const row of db.select().from(workspaces).where(and(eq(workspaces.state, "archived"), free)).all()) {
        if (!hasOpenPull(pullsOf(db, row))) continue;
        db.update(workspaces).set({ state: "idle", archivedAt: null }).where(eq(workspaces.id, row.id)).run();
        reopened++;
      }
      return { archived, reopened };
    });
  }

  /**
   * Por qué no se puede borrar el worktree sin perder trabajo; `undefined` si todo está en el remoto. Sin la
   * carpeta (la borraron a mano) lo que queda es la branch local, que `branch -D` se llevaría: se revisa su punta.
   */
  async function unpushedWork(row: Row, cfg: RepoConfig, present: boolean): Promise<string | undefined> {
    const tip = await tryGit(cfg.path, ["rev-parse", "--verify", "--quiet", `refs/heads/${row.branch}`]);
    let head = tip;
    if (present) {
      const inWorktree = (...args: string[]) => git(row.path, args);
      if (await rebaseInProgress(inWorktree)) return "tiene un rebase en curso";
      if ((await inWorktree("status", "--porcelain")) !== "") return "tiene cambios sin commitear";
      head = await inWorktree("rev-parse", "HEAD");
      if (tip !== undefined && tip !== head) return "su HEAD no es la punta de la branch";
    }
    if (head === undefined) return undefined;
    // Lo que GitHub ya tiene: lo último que pusheó el core, la punta de su PR (con squash la branch remota puede
    // haberse borrado), `origin/<branch>` y la branch por defecto (una branch sin commits propios, o mergeada con
    // merge commit). Que HEAD sea ancestro de cualquiera basta; un commit de más, no.
    const remoteTip = (ref: string) => tryGit(cfg.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${REMOTE}/${ref}`]);
    const pushed = [row.remoteSha, await remoteTip(row.branch), ...pullsOf(store.db, row).map((p) => p.headSha), await remoteTip(cfg.defaultBranch)];
    for (const sha of pushed) if (sha && (await isAncestor(cfg.path, head, sha))) return undefined;
    return "tiene commits sin pushear";
  }

  /**
   * El PR de la branch se mergeó: GitHub lo dice, o una cola de merge (bors) lo cerró y su contenido ya está en la
   * branch por defecto (`landedCommit`, sobre lo que el repo ya trajo del remoto). Si no se puede saber, no.
   */
  async function wasMerged(row: Row, cfg: RepoConfig): Promise<boolean> {
    const pulls = pullsOf(store.db, row);
    if (pulls.some((p) => p.state === "merged")) return true;
    for (const pull of pulls) {
      if (pull.state !== "closed") continue;
      if ((await landedCommit(cfg.path, { headSha: pull.headSha, defaultBranch: cfg.defaultBranch })) !== undefined) return true;
    }
    return false;
  }

  /**
   * Borra un worktree sin dueña. La fila se saca primero, en una transacción que exige que siga en el mismo estado y
   * sin dueña con el mismo token: un `acquire` que lo tome en medio gana, y aquí no se toca nada. Si git falla, la
   * fila vuelve. `auto` es la limpieza: solo borra archivados y nunca uno con un PR abierto. A mano se borra también
   * uno `idle`, aunque su PR siga abierto (si hace falta, el próximo `attach` lo recrea desde el remoto).
   */
  async function remove(row: Row, { auto }: { auto: boolean }): Promise<{ removed: true } | { removed: false; reason: string }> {
    const cfg = repoConfig(row.repoId);
    return withRepoLock(row.repoId, async () => {
      const present = existsSync(row.path);
      const unpushed = await unpushedWork(row, cfg, present);
      if (unpushed !== undefined) return { removed: false, reason: unpushed };
      const claimed = store.tx(({ db }) => {
        if (auto && hasOpenPull(pullsOf(db, row))) return undefined;
        const mine = and(
          eq(workspaces.id, row.id),
          eq(workspaces.state, auto ? "archived" : row.state),
          eq(workspaces.fencingToken, row.fencingToken),
          isNull(workspaces.holderRunId),
        );
        return db.delete(workspaces).where(mine).returning().get();
      });
      if (!claimed) return { removed: false, reason: "cambió mientras se revisaba (otra corrida lo tomó o su PR se reabrió)" };
      try {
        await tryGit(cfg.path, ["worktree", "unlock", row.path]);
        // Si borraron la carpeta a mano, git sigue teniéndola registrada y `remove` pide `--force`.
        await git(cfg.path, ["worktree", "remove", ...(present ? [] : ["--force"]), row.path]);
      } catch (error) {
        store.tx(({ db }) => db.insert(workspaces).values(claimed).onConflictDoNothing().run());
        await tryGit(cfg.path, ["worktree", "lock", "--reason", WORKTREE_LOCK_REASON, row.path]);
        throw error;
      }
      // La branch la creó el sistema (un `acquire` nuevo rechaza una que ya existía) y ya está en el remoto: dejarla
      // haría que el próximo `acquire` de ese nombre la tomara por una del usuario.
      await tryGit(cfg.path, ["branch", "-D", row.branch]);
      return { removed: true };
    });
  }

  /** Por qué un worktree no se puede borrar a mano sin mirar git: lo tiene una corrida o se está creando. */
  function busy(row: Row): string | undefined {
    if (row.state === "creating") return "se está creando";
    if (row.holderRunId !== null || row.state === "leased") return "lo tiene una corrida";
    return undefined;
  }

  async function cleanup(): Promise<CleanupResult> {
    const { archived, reopened } = reconcile();
    const candidates = store.db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.state, "archived"), isNull(workspaces.holderRunId), isNotNull(workspaces.archivedAt)))
      .all();
    const result: CleanupResult = { archived, reopened, removed: 0, kept: 0 };
    const failures: Error[] = [];
    for (const row of candidates) {
      try {
        const expired = row.archivedAt !== null && row.archivedAt <= now() - ARCHIVE_TTL_MS;
        if (!expired && !(await wasMerged(row, repoConfig(row.repoId)))) continue;
        if ((await remove(row, { auto: true })).removed) result.removed++;
        else result.kept++;
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `No se pudo borrar ${failures.length} worktree(s) archivados: ${failures.map((e) => e.message).join("; ")}`);
    }
    return result;
  }

  /** El PR que manda en la branch: uno abierto o local si lo hay; si no, el de número más alto. */
  function prOf(row: Row): Worktree["pr"] {
    const pulls = store.db
      .select({ number: pullRequests.number, state: pullRequests.state })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, row.repoId), eq(pullRequests.headRef, row.branch)))
      .all();
    if (pulls.length === 0) return null;
    const live = pulls.find((p) => p.state === "open" || p.state === "local");
    return live ?? pulls.reduce((a, b) => ((b.number ?? 0) > (a.number ?? 0) ? b : a));
  }

  /** Los worktrees del core, por repo y branch, con su PR y por qué no se podrían borrar ahora. */
  async function list(): Promise<Worktree[]> {
    const rows = store.db
      .select({ ws: workspaces, repo: repos.name })
      .from(workspaces)
      .innerJoin(repos, eq(repos.id, workspaces.repoId))
      .all()
      .sort((a, b) => a.repo.localeCompare(b.repo) || a.ws.branch.localeCompare(b.ws.branch));
    const out: Worktree[] = [];
    for (let i = 0; i < rows.length; i += LIST_CONCURRENCY) {
      const chunk = rows.slice(i, i + LIST_CONCURRENCY);
      out.push(
        ...(await Promise.all(
          chunk.map(async ({ ws, repo }) => {
            const [sizeBytes, blocked] = await Promise.all([
              diskBytes(ws.path),
              busy(ws) ?? unpushedWork(ws, repoConfig(ws.repoId), existsSync(ws.path)).catch((error: unknown) => `no se pudo revisar: ${error instanceof Error ? error.message : String(error)}`),
            ]);
            return {
              id: ws.id as WorkspaceId,
              repoId: ws.repoId,
              repo,
              branch: ws.branch,
              path: ws.path,
              state: ws.state,
              runId: ws.holderRunId,
              archivedAt: ws.archivedAt,
              sizeBytes,
              retained: ws.state === "archived" && ws.archivedAt !== null && ws.archivedAt <= now() - ARCHIVE_TTL_MS && blocked != null,
              pr: prOf(ws),
              blocked: blocked ?? null,
            };
          }),
        )),
      );
    }
    return out;
  }

  /**
   * Borra a mano los worktrees de `ids` (`remove` sin `auto`), uno por uno: el que no se puede, vuelve como `kept` con
   * el motivo y los demás siguen. Un error de git en uno lo deja `kept` con el mensaje.
   */
  async function removeMany(ids: readonly WorkspaceId[]): Promise<WorktreeRemoval[]> {
    const out: WorktreeRemoval[] = [];
    for (const id of ids) {
      const row = store.db.select().from(workspaces).where(eq(workspaces.id, id)).get();
      if (!row) {
        out.push({ id, outcome: "missing", reason: null });
        continue;
      }
      const reason = busy(row);
      if (reason !== undefined) {
        out.push({ id, outcome: "kept", reason });
        continue;
      }
      try {
        const done = await remove(row, { auto: false });
        out.push(done.removed ? { id, outcome: "removed", reason: null } : { id, outcome: "kept", reason: done.reason });
      } catch (error) {
        out.push({ id, outcome: "kept", reason: `git no pudo borrarlo: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    return out;
  }

  return { cleanup, list, removeMany };
}
