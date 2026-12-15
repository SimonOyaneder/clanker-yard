import { FlowDef, LIVE_RUN_STATUSES, type IssueId, type PrRef, type RepoId } from "@clanker/api";
import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, notExists, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { defs, defVersions, prParents, pullRequests, runs, watchMarks } from "../store/schema";
import type { Repos } from "../repos/repos";
import type { Store } from "../store/store";
import type { PrRow } from "./pr-cache";

// Las lecturas de `pull_requests` que hacen los demás módulos (Watch, el Scheduler, la limpieza, las acciones):
// la forma de la fila es de `PrCache`, y lo que se pregunta de ella vive aquí, junto a él. Las escrituras siguen
// en las acciones que las hacen (`pr.publish`, el restack, `republish`), cada una dentro de su transacción.

type Db = Store["db"];

/** Una fila de un PR que ya está en GitHub: todas menos las `local`, que no tienen número (lo exige un CHECK de la tabla). */
export type GithubPrRow = PrRow & { number: number; nodeId: string };

/** Los PRs ya publicados en GitHub que cumplen `where`, en orden de número: la consulta deja fuera los `local`. */
export function githubPulls(db: Db, where?: SQL): GithubPrRow[] {
  return db
    .select()
    .from(pullRequests)
    .where(and(ne(pullRequests.state, "local"), where))
    .orderBy(asc(pullRequests.number))
    .all() as GithubPrRow[];
}

/**
 * El `PrRef` de GitHub de una fila: la cuenta y el `owner/name` salen del remoto de su repo. `undefined` si el PR es
 * `local` (sin número), o si el repo ya no está registrado o no tiene remoto (sin cuenta de GitHub conectada).
 */
export function prRefOf(repos: Pick<Repos, "get" | "config">, { repoId, number }: Pick<PrRow, "repoId" | "number">): PrRef | undefined {
  const remote = number !== null && repos.get(repoId) && repos.config(repoId).remote;
  return remote ? { account: remote.account, repo: remote.repo, number } : undefined;
}

/** El PR por su id interno (`pr_...`), sea del sistema o no. */
export function prById(db: Db, id: string): PrRow | undefined {
  return db.select().from(pullRequests).where(eq(pullRequests.id, id)).get();
}

function livePrRoot(id: string) {
  return and(eq(runs.subjectType, "pr"), eq(runs.subjectId, id), isNull(runs.parentRunId), inArray(runs.status, LIVE_RUN_STATUSES));
}

/** Una corrida raíz vigente de cualquiera de estos flujos sobre el PR. */
export function livePrFlow(db: Db, id: string, slugs: string[]) {
  return db.select({ id: runs.id }).from(runs).innerJoin(defs, eq(defs.id, runs.flowDefId))
    .where(and(livePrRoot(id), inArray(defs.slug, slugs))).get();
}

/** También mientras el rebase espera al subflujo de feedback. La versión fijada puede ser de un pack. */
export function hasLiveConflictFlow(db: Db, id: string): boolean {
  return db.select({ body: defVersions.body }).from(runs)
    .innerJoin(defVersions, and(eq(defVersions.defId, runs.flowDefId), eq(defVersions.version, runs.flowVersion)))
    .where(livePrRoot(id)).all()
    .some(({ body }) => FlowDef.safeParse(body).data?.trigger.type === "pr.conflict");
}

/** El PR abierto de una branch del repo, si hay uno. */
export function openPrOfBranch(db: Db, repoId: RepoId, branch: string): GithubPrRow | undefined {
  return githubPulls(db, and(eq(pullRequests.repoId, repoId), eq(pullRequests.headRef, branch), eq(pullRequests.state, "open")))[0];
}

/** Todos los PRs de una branch del repo, abiertos o no (con squash una branch puede haber tenido varios). */
export function prsOfBranch(db: Db, repoId: RepoId, branch: string): Pick<PrRow, "state" | "headSha">[] {
  return db
    .select({ state: pullRequests.state, headSha: pullRequests.headSha })
    .from(pullRequests)
    .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.headRef, branch)))
    .all();
}

/** Los PRs abiertos que abrió el sistema para esas issues. */
export function openOwnedPrsOfIssues(db: Db, issueIds: readonly IssueId[]): PrRow[] {
  if (issueIds.length === 0) return [];
  return db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.owned, true), inArray(pullRequests.state, ["open", "local"]), inArray(pullRequests.issueId, [...issueIds])))
    .all();
}

/** Pisos sobre el PR raíz: cada PR local o abierto suma uno al más profundo de sus padres aún abiertos. */
export function openPrDepths(db: Db, repoIds: RepoId[]): Map<string, number> {
  const rows = db.select({ id: pullRequests.id, repo: pullRequests.repoId, head: pullRequests.headRef, base: pullRequests.baseRef, parent: prParents.parentId })
    .from(pullRequests).leftJoin(prParents, eq(prParents.childId, pullRequests.id))
    .where(and(inArray(pullRequests.repoId, repoIds), inArray(pullRequests.state, ["open", "local"]))).all();
  const byHead = new Map(rows.map((pr) => [`${pr.repo}:${pr.head}`, pr.id]));
  const parents = new Map<string, Set<string>>();
  for (const { id, repo, base, parent } of rows) {
    const linked = parents.get(id) ?? new Set<string>();
    if (parent) linked.add(parent);
    const basePr = byHead.get(`${repo}:${base}`);
    if (basePr) linked.add(basePr);
    parents.set(id, linked);
  }
  const depths = new Map<string, number>();
  function depth(id: string): number {
    const known = depths.get(id);
    if (known !== undefined) return known;
    depths.set(id, Infinity); // Un ciclo no admite otro piso.
    let result = 0;
    for (const parent of parents.get(id)!) {
      if (parents.has(parent)) result = Math.max(result, 1 + depth(parent));
    }
    depths.set(id, result);
    return result;
  }
  for (const id of parents.keys()) depth(id);
  return depths;
}

/** Los PRs abiertos cuyo detalle ya se leyó alguna vez. */
export function openPrsWithDetail(db: Db): PrRow[] {
  return db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.state, "open"), isNotNull(pullRequests.detail)))
    .all();
}

/** Si el PR del repo tiene hold ("no mergear nunca"); un PR que el caché no conoce no lo tiene. */
export function prHold(db: Db, repoId: RepoId, number: number): boolean {
  return (
    db
      .select({ hold: pullRequests.hold })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.number, number)))
      .get()?.hold ?? false
  );
}

function liveChildren(db: Db, parentId: string | typeof pullRequests.id) {
  const child = alias(pullRequests, "child");
  return db
    .select({ id: prParents.childId })
    .from(prParents)
    .innerJoin(child, eq(child.id, prParents.childId))
    .where(and(eq(prParents.parentId, parentId), inArray(child.state, ["open", "local"])));
}

export function hasLiveChildren(db: Db, parentId: string): boolean {
  return liveChildren(db, parentId).limit(1).get() !== undefined;
}

/**
 * Los PRs del sistema cerrados (sin merge) con su detalle leído y algún hijo abierto o local, que todavía no tienen la
 * marca `checked` en su punta: los que una cola de merge pudo haber mergeado sin que nadie lo revisara (Watch).
 */
export function closedPrsWithLiveChildren(db: Db, checked: string): PrRow[] {
  // Watch lo pregunta en cada despertar (cada 2 s) y los cerrados solo crecen: el filtro va entero en SQL, así el
  // `detail` (el `PrState` en JSON) solo se lee y parsea de los pocos que calzan.
  return db
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.state, "closed"),
        eq(pullRequests.owned, true),
        isNotNull(pullRequests.detail),
        exists(liveChildren(db, pullRequests.id)),
        notExists(
          db
            .select({ id: watchMarks.id })
            .from(watchMarks)
            .where(and(eq(watchMarks.prId, pullRequests.id), inArray(watchMarks.kind, [checked, "pr.merged"]))),
        ),
      ),
    )
    .all();
}
