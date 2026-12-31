import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IssueId, PrRef, RunId, RepoId } from "@clanker/api";
import { and, eq, inArray } from "drizzle-orm";
import * as z from "zod";
import { ApplyArgs, cleanMessage, commitsApplyAction } from "../../commits/apply";
import { preparePush } from "../../commits/prepare-push";
import { tryGit } from "../../git/git";
import { snapshotTree } from "../../git/tree";
import type { Connections } from "../../connections/connections";
import { openDecision } from "../../decisions/decisions";
import { githubUnauthorized } from "../../breakers/breakers";
import { PermanentActionError, type ActionCtx, type ActionDef, type ActionResult } from "../../flows/catalog";
import { claimPr } from "../../flows/subjects";
import type { Packs } from "../../packs/packs";
import type { Recipes } from "../../recipe/recipe";
import { newId } from "../../store/conventions";
import { type CombinedBaseParent, combinedBases, issues, prParents, projects, pullRequests, runs, workspaces as workspacesTable } from "../../store/schema";
import type { Store, Tx } from "../../store/store";
import type { RepoConfig } from "../../repos/repos";
import { RebaseError, type Workspaces, type WorkspaceRef } from "../../workspaces/workspaces";
import { pushOrThrow } from "./push";
import { publishScreenshots } from "../screenshots";
import { assignOrNote, findOpenPull, openPull, type Pull } from "./pulls";

const PublishArgs = ApplyArgs.extend({
  /** El reporte del committer: de él lee los commits (como `commits.apply`) y el título y cuerpo del PR. */
  // El título vacío no se rechaza aquí: sin commits es "nada que publicar" y vuelve al committer (`replan`), no un error de args.
  plan: ApplyArgs.shape.plan.extend({ pr: z.object({ title: z.string(), body: z.string() }) }),
  /** El PR se abre en draft; solo `false` lo abre listo para review. */
  draft: z.boolean().default(true),
  /** PRs de los que este depende, como `repo#n` (un PR apilado): el cuerpo abre con "Depende de ...". */
  dependsOn: z.array(z.string().regex(/^[^\s#]+#\d+$/, "debe ser repo#n")).default([]),
  /** El árbol que los commits deben dejar (`pr.replay` lo calcula al rehacer un PR): otro y no se publica nada. */
  expectTree: z.string().optional(),
  forceRemote: z.boolean().optional(),
});


export interface PrPublishDeps {
  store: Store;
  workspaces: Workspaces;
  recipes: Recipes;
  repoConfig: (repoId: RepoId) => RepoConfig;
  connections: Pick<Connections, "githubClient">;
  packs: Packs;
}

/**
 * `pr.publish` (`docs/design.html#d-flows`, etapas y efectos externos): `commits.apply`, push con lease
 * y PR draft, cada etapa con `ctx.once`, así que un reintento tras un corte retoma donde quedó y no
 * duplica commits, push ni PR. El PR sale con la identidad de la cuenta del repo (su token) y sin
 * líneas que lo firmen como hecho por una IA. El título parte con `[KEY]` de la issue de la corrida (`titleWithKey`,
 * sea cual sea su tracker) y el PR nuevo se asigna a esa misma cuenta; si GitHub no deja asignarlo, la publicación sigue
 * y queda una nota en la Bandeja.
 *
 * - Commits: los de `commits.apply` (que ya reconoce los suyos si el corte llegó antes de guardarse).
 * - Push: `preparePush` y `workspaces.push` con lease. Un lease rechazado (alguien más pusheó) no se
 *   arregla reintentando y un 401 sí puede (reconectando la cuenta), así que ese lanza con su backoff.
 * - PR: se busca el abierto de la branch antes de crearlo. Título y cuerpo salen del plan del committer
 *   (que sigue la plantilla del pack) sin las secciones de `conventions.pr.omitSections`; `dependsOn`
 *   agrega "Depende de repo#n". Con una base combinada (`combined_bases`, ver `workspaces.combineBase`) el PR
 *   se abre contra la branch del primer padre, con una nota al principio del cuerpo de qué otros PRs aportan
 *   commits, y cuelga de todos ellos (`pr_parents`). Queda en `pull_requests` (`owned`) enlazado a la issue y la corrida, y
 *   emite `pr.opened`.
 *
 * Outcomes: `ok` (output `pr`: la `PrRef`, más `url` y `head`) y `replan` (`failures` va de vuelta al
 * committer: el plan no se puede aplicar, no trae commits, trae commits sin título de PR, un hook rechazó un commit o los commits
 * del agente no cuadran). Con `stackMode: "local"` y base distinta de la branch por defecto, `local`
 * devuelve `{ prId, branch, base, head }` sin push ni PR remoto; el autosquash se prepara en un worktree
 * separado y su resultado se guarda antes de mover la branch, para poder retomar un corte.
 */
export function prPublishAction(deps: PrPublishDeps): ActionDef<typeof PublishArgs> {
  const { store, workspaces, packs } = deps;
  const apply = commitsApplyAction({ workspaces, recipes: deps.recipes });

  async function publish(args: z.infer<typeof PublishArgs>, ctx: ActionCtx): Promise<ActionResult> {
    const { ws, plan } = args;
    const row = store.db.select().from(workspacesTable).where(eq(workspacesTable.id, ws.workspaceId)).get();
    if (!row) throw new PermanentActionError(`No existe el workspace ${ws.workspaceId}.`);
    const { remote, defaultBranch } = deps.repoConfig(row.repoId);
    if (!remote) throw new PermanentActionError(`El repo ${row.repoId} no tiene remoto configurado: no se puede publicar.`);

    // Sin commits no hace falta título: abajo es "nada que publicar".
    const bareTitle = cleanMessage(plan.pr.title).split("\n")[0]!.trim();
    if (bareTitle === "" && plan.commits.length > 0) return { outcome: "replan", output: { failures: "El plan no trae el título del PR (`pr.title`)." } };

    // Fijar la decisión antes de actualizar la fila: si el core cae después, esta visita nunca
    // aplica los ids de hunks del plan anterior, ni siquiera cuando HEAD ya calza con baseSha.
    const moved = await ctx.once("plan-base", () => resetParent(deps, ws, row, args.expectTree !== undefined));
    if (moved) {
      workspaces.validate(ws);
      store.db.update(workspacesTable).set({ baseRef: moved.branch, baseSha: moved.sha, headSha: moved.sha })
        .where(eq(workspacesTable.id, ws.workspaceId)).run();
      return { outcome: "replan", output: { failures: `La rama se movió a ${moved.branch}. Usa el hunks.json regenerado contra ${moved.sha.slice(0, 9)}.` } };
    }
    const applied = await apply.run(args, ctx);
    if (applied.outcome !== "ok") return { outcome: "replan", output: applied.output };
    const { commits, tree } = z.object({ commits: z.array(z.object({ sha: z.string() })), tree: z.string() }).parse(applied.output);
    if (args.expectTree !== undefined && tree !== args.expectTree) {
      throw new PermanentActionError(`Los commits dejan el árbol ${tree.slice(0, 9)} y no el esperado ${args.expectTree.slice(0, 9)}: no se publica.`);
    }
    const tip = commits.at(-1)?.sha;
    if (tip === undefined) {
      return { outcome: "replan", output: { failures: "El plan no tiene commits: no hay nada que publicar." } };
    }

    // Un padre pudo mergearse mientras la corrida trabajaba: nadie recalcula una base que aún no tiene PR, así que se hace aquí.
    const settled = await ctx.once("base", () => settleBase(deps, ctx.runId, ws, row, tip));

    const [owner = "", name = ""] = remote.repo.split("/");
    const pack = packs.packFor({ githubOrg: owner });
    const title = titleWithKey(bareTitle, issueKey(store, ctx.runId));
    const { baseRef, parents } = settled;
    const body = prBody(cleanMessage(plan.pr.body), pack.conventions.pr?.omitSections ?? [], args.dependsOn, parents);
    const run = store.db.select().from(runs).where(eq(runs.id, ctx.runId)).get();
    const localMode = await ctx.once("mode", async () => {
      const project = run?.projectId ? store.db.select({ stackMode: projects.stackMode }).from(projects).where(eq(projects.id, run.projectId)).get() : undefined;
      return !args.forceRemote && project?.stackMode === "local" && baseRef !== defaultBranch;
    });
    if (localMode) {
      const local = await ctx.once("local", async () => {
        workspaces.validate(ws);
        const existing = store.db.select().from(pullRequests)
          .where(and(eq(pullRequests.repoId, row.repoId), eq(pullRequests.headRef, ws.branch), eq(pullRequests.state, "local"))).get();
        if (existing) return { prId: existing.id, branch: existing.headRef, base: existing.baseRef, head: existing.headSha };

        const prepared = await ctx.once("local:prepare", () => prepareLocal(workspaces, ws, settled.head, args.messagePattern));
        if (prepared.outcome === "replan") return { replan: prepared.failures };
        if (prepared.outcome === "squash-failed") throw new PermanentActionError(prepared.failures);
        const current = await workspaces.git(ws, "rev-parse", "HEAD");
        if ((current !== prepared.before && current !== prepared.head) || await snapshotTree(ws.path) !== prepared.tree) {
          return { replan: `La branch ${ws.branch} cambió después de preparar el PR local: vuelve a planificar sus commits.` };
        }
        await workspaces.git(ws, "reset", "--quiet", "--mixed", prepared.head);
        const prId = newId("pr");
        store.tx((tx) => {
          tx.db.insert(pullRequests).values({
            id: prId, repoId: row.repoId, number: null, nodeId: null,
            headRef: ws.branch, baseRef, headSha: prepared.head, state: "local", isDraft: args.draft,
            title, body, owned: true, runId: ctx.runId,
            issueId: run?.subjectType === "issue" ? (run.subjectId as IssueId) : null,
            headChangedAt: Date.now(),
          }).run();
          claimAndLinkPull(tx, ctx.runId, prId, row.repoId, [baseRef, ...parents.map((p) => p.branch)]);
          tx.emit({
            type: "pr.saved_local", origin: "core", runId: ctx.runId,
            ...(run?.projectId && { projectId: run.projectId }),
            subject: { type: "pr", id: prId },
            payload: { repo: remote.repo, branch: ws.branch, base: baseRef },
          });
        });
        return { prId, branch: ws.branch, base: baseRef, head: prepared.head };
      });
      if ("replan" in local) return { outcome: "replan", output: { failures: local.replan } };
      return { outcome: "local", output: local };
    }

    const pushed = await ctx.once("push", async () => {
      const prepared = await preparePush(workspaces, ws, { knownSha: settled.head, base: workspaces.baseSha(ws), council: false, messagePattern: args.messagePattern });
      if (prepared.outcome === "replan") return { replan: prepared.failures };
      if (prepared.outcome === "squash-failed") throw new PermanentActionError(prepared.failures);
      await pushOrThrow(workspaces, ws, remote.account, { council: false });
      return { head: prepared.head };
    });
    if ("replan" in pushed) return { outcome: "replan", output: { failures: pushed.replan } };

    const pull = await ctx.once("pr", async () => {
      workspaces.validate(ws);
      const client = deps.connections.githubClient(remote.account);
      const existing = await findOpenPull(client, owner, name, ws.branch);
      const demo = !existing && !args.expectTree && pack.conventions.pr?.screenshots?.[name]
        ? await ctx.once("screenshots", () => publishScreenshots(client, owner, name, row.path)) : "";
      const pull = existing ?? (await openPull(client, owner, name, { title, body: body + demo, head: ws.branch, base: baseRef, draft: args.draft }));
      recordPull(store, ctx, { repoId: row.repoId, repo: remote.repo, pull, headRef: ws.branch, baseRef, parentBranches: parents.map((p) => p.branch) });
      if (!existing) await assignOrNote(store, client, ctx.runId, { owner, repo: name, number: pull.number, assignee: remote.account });
      return pull;
    });

    const pr: PrRef = { account: remote.account, repo: remote.repo, number: pull.number };
    return { outcome: "ok", output: { pr, url: pull.html_url, head: pushed.head } };
  }

  return {
    name: "pr.publish",
    args: PublishArgs,
    outcomes: ["ok", "replan", "local"],
    effects: "remote",
    run: publish,
  };
}

async function prepareLocal(workspaces: Workspaces, ws: WorkspaceRef, knownSha: string, messagePattern: string | undefined) {
  const options = { knownSha, base: workspaces.baseSha(ws), council: true, messagePattern };
  const reconciled = await preparePush(workspaces, ws, options);
  if (reconciled.outcome !== "ok") return reconciled;
  const dir = mkdtempSync(join(tmpdir(), "clanker-local-"));
  const verify = { ...ws, path: join(dir, "worktree") };
  try {
    await workspaces.git(ws, "worktree", "add", "--detach", verify.path, reconciled.head);
    const prepared = await preparePush(workspaces, verify, { ...options, knownSha: reconciled.head, council: false });
    if (prepared.outcome !== "ok") return prepared;
    return { outcome: prepared.outcome, head: prepared.head, before: reconciled.head, tree: await workspaces.git(verify, "rev-parse", "HEAD^{tree}") };
  } finally {
    await tryGit(ws.path, ["worktree", "remove", "--force", verify.path]);
    rmSync(dir, { recursive: true, force: true });
    await tryGit(ws.path, ["worktree", "prune"]);
  }
}

/** Con qué base y qué padres se abre el PR, y la punta de la branch (`head`, que cambia si hubo que rehacer la base). */
interface SettledBase {
  head: string;
  baseRef: string;
  parents: CombinedBaseParent[];
}

/**
 * La base con que sale el PR. Con una base combinada el PR apunta al primer padre (GitHub admite una sola base y el
 * resto viaja en los merges de la branch); apilado, a la branch de su padre. Si alguno de esos padres ya se mergeó o
 * cerró (se pregunta a GitHub, no al caché: Watch puede ir atrás), la base se recalcula como lo haría `stack.restack`
 * con los que siguen abiertos, o es la branch por defecto si no queda ninguno. Los commits propios (`tip` es el
 * último) se rehacen sobre la base nueva antes de pushear nada, así que nada se fuerza. Si no se pueden rehacer
 * (conflicto, merge de otra branch), la branch queda como estaba, el PR se abre igual sobre la base correcta, y
 * una nota deja avisado; Watch levanta el conflicto si es real. Sin padres cerrados no cambia nada.
 */
async function settleBase(deps: PrPublishDeps, runId: RunId, ws: WorkspaceRef, row: typeof workspacesTable.$inferSelect, tip: string): Promise<SettledBase> {
  const { store, workspaces } = deps;
  const { remote, defaultBranch } = deps.repoConfig(row.repoId);
  if (!remote) throw new PermanentActionError(`El repo ${row.repoId} no tiene remoto configurado: no se puede publicar.`);
  const combined = store.db
    .select()
    .from(combinedBases)
    .where(and(eq(combinedBases.repoId, row.repoId), eq(combinedBases.branch, row.baseRef), eq(combinedBases.status, "active")))
    .get();
  const declared = combined?.parents ?? [];
  const unchanged = { head: tip, baseRef: declared[0]?.branch ?? row.baseRef, parents: declared };
  const watched = combined ? declared.map((parent) => parent.branch) : row.baseRef === defaultBranch ? [] : [row.baseRef];
  if (watched.length === 0) return unchanged;

  const [owner = "", name = ""] = remote.repo.split("/");
  const client = deps.connections.githubClient(remote.account);
  const open = new Set<string>();
  for (const branch of watched) {
    // Un padre local (stacks locales) sigue vivo aunque GitHub tenga un PR viejo y cerrado de esa branch (uno que se pasó
    // a local): no hay que preguntarle a GitHub.
    const local = store.db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .where(and(eq(pullRequests.repoId, row.repoId), eq(pullRequests.headRef, branch), eq(pullRequests.state, "local")))
      .get();
    if (local) {
      open.add(branch);
      continue;
    }
    const { data } = await client.request("GET /repos/{owner}/{repo}/pulls", { owner, repo: name, head: `${owner}:${branch}`, state: "all" });
    const pulls = z.array(z.object({ state: z.enum(["open", "closed"]) })).parse(data);
    // Sin ningún PR no hay cómo saber que se mergeó: se deja como estaba.
    if (pulls.length === 0 || pulls.some((pull) => pull.state === "open")) open.add(branch);
  }
  if (watched.every((branch) => open.has(branch))) return unchanged;

  if ((await workspaces.fetch(row.repoId)) === "unauthorized") {
    throw githubUnauthorized(remote.account, `traer el repo para publicar ${ws.branch}`);
  }
  const parents = declared.filter((parent) => open.has(parent.branch));
  const baseRef = parents[0]?.branch ?? defaultBranch;
  let result;
  try {
    result = combined
      ? await workspaces.restackCombined(ws, { council: false, branch: row.baseRef, parents })
      : await workspaces.restack(ws, {
          council: false,
          onto: await workspaces.git(ws, "rev-parse", `refs/remotes/origin/${defaultBranch}`),
          from: workspaces.baseSha(ws),
          base: defaultBranch,
        });
  } catch (error) {
    if (!(error instanceof RebaseError)) throw error;
    result = { outcome: "error" as const, failures: error.message };
  }
  if (result.outcome === "restacked" || result.outcome === "uptodate") {
    return { head: await workspaces.git(ws, "rev-parse", "HEAD"), baseRef, parents };
  }
  const why = "failures" in result ? result.failures : result.outcome;
  store.tx((tx) =>
    openDecision(tx, {
      kind: "note",
      title: `${ws.branch} sale sobre ${baseRef} sin recalcular su base`,
      body: `Su base (${watched.join(", ")}) ya se mergeó o cerró y no se pudo rehacer la branch sobre ${baseRef}: ${why}. El PR se abre sobre ${baseRef} con la historia que tenía; si choca, el flujo de rebase por conflicto lo toma.`,
      runId,
    }),
  );
  return { head: tip, baseRef, parents };
}

/** Solo adopta un reset directo desde la base a la punta conocida de otro PR del repo. Un commit
 * propio, un HEAD detached o una base combinada no autorizan reinterpretar el diff de la issue. */
async function resetParent(deps: PrPublishDeps, ws: WorkspaceRef, row: typeof workspacesTable.$inferSelect, replay: boolean) {
  if (replay || row.remoteSha || row.baseRef.startsWith("clanker/base/")) return null;
  const git = (...args: string[]) => deps.workspaces.git(ws, ...args);
  const sha = await git("rev-parse", "HEAD");
  if (sha === row.baseSha || await tryGit(ws.path, ["symbolic-ref", "HEAD"]) !== `refs/heads/${row.branch}`) return null;
  const history = (await git("reflog", "show", "-2", "--format=%H %gs", `refs/heads/${row.branch}`)).split("\n");
  const prefix = `${sha} reset: moving to origin/`;
  if (!history[0]?.startsWith(prefix) || !history[1]?.startsWith(`${row.baseSha} `)) return null;
  const branch = history[0].slice(prefix.length);
  if (branch === row.branch || await tryGit(ws.path, ["rev-parse", "--verify", `refs/remotes/origin/${row.branch}`])) return null;
  const parent = deps.store.db.select({ id: pullRequests.id }).from(pullRequests)
    .where(and(eq(pullRequests.repoId, row.repoId), eq(pullRequests.headRef, branch), eq(pullRequests.headSha, sha))).get();
  return parent ? { branch, sha } : null;
}

/** La key de la issue de la corrida, o `undefined` si la corrida no es de una issue o su tracker no le da key. */
function issueKey(store: Store, runId: RunId): string | undefined {
  const run = store.db.select().from(runs).where(eq(runs.id, runId)).get();
  if (run?.subjectType !== "issue") return undefined;
  return store.db.select({ key: issues.key }).from(issues).where(eq(issues.id, run.subjectId as IssueId)).get()?.key || undefined;
}

/** El título como `[KEY] título`: un `[KEY]` que ya traiga, al inicio, al final o en medio, se saca y queda solo al inicio. */
export function titleWithKey(title: string, key: string | undefined): string {
  if (!key) return title;
  const bare = title.replaceAll(`[${key}]`, " ").replace(/\s+/g, " ").trim();
  return bare ? `[${key}] ${bare}` : `[${key}]`;
}

/**
 * Guarda el PR (y de qué PR abierto cuelga, `pr_parents`) y emite `pr.opened` en la misma tx. Si la fila ya estaba (un reintento tras un corte
 * después de guardarla) no hace nada: ni la pisa ni repite el evento.
 */
function recordPull(
  store: Store,
  ctx: ActionCtx,
  { repoId, repo, pull, headRef, baseRef, parentBranches }: { repoId: RepoId; repo: string; pull: Pull; headRef: string; baseRef: string; parentBranches: string[] },
): void {
  const run = store.db.select().from(runs).where(eq(runs.id, ctx.runId)).get();
  store.tx((tx) => {
    const { db, emit } = tx;
    const values = {
      nodeId: pull.node_id,
      headRef,
      baseRef,
      headSha: pull.head.sha,
      state: pull.state,
      isDraft: pull.draft,
      // `subject_id` es de cualquier sujeto: con `subjectType` issue es el id de una issue.
      issueId: run?.subjectType === "issue" ? (run.subjectId as IssueId) : null,
      runId: ctx.runId,
      owned: true,
      headChangedAt: Date.now(),
    };
    // Si Watch ya lo había descubierto (un reintento tras un corte entre abrirlo y guardarlo) la fila existe
    // sin `owned`: se adopta. Una fila ya `owned` es un reintento de este mismo registro y no se toca.
    const saved = db
      .insert(pullRequests)
      .values({ id: newId("pr"), repoId, number: pull.number, ...values })
      .onConflictDoUpdate({ target: [pullRequests.repoId, pullRequests.number], set: values, setWhere: eq(pullRequests.owned, false) })
      .returning({ id: pullRequests.id })
      .get();
    if (!saved) return;
    claimAndLinkPull(tx, ctx.runId, saved.id, repoId, [baseRef, ...parentBranches]);
    emit({
      type: "pr.opened",
      origin: "core",
      runId: ctx.runId,
      ...(run?.projectId && { projectId: run.projectId }),
      subject: { type: "pr", id: saved.id },
      payload: { repo, number: pull.number, url: pull.html_url },
    });
  });
}

function claimAndLinkPull(tx: Tx, runId: RunId, prId: string, repoId: RepoId, parentBranches: string[]): void {
  claimPr(tx, runId, prId);
  const parents = tx.db.select({ id: pullRequests.id }).from(pullRequests)
    .where(and(eq(pullRequests.repoId, repoId), inArray(pullRequests.headRef, parentBranches), inArray(pullRequests.state, ["open", "local"])))
    .all();
  for (const parent of parents) tx.db.insert(prParents).values({ childId: prId, parentId: parent.id }).run();
}

/**
 * El cuerpo sin las secciones omitidas, con arriba el aviso de la base combinada (si el PR tiene `combined`: sus
 * padres en orden) y el de dependencia si el PR está apilado.
 */
function prBody(body: string, omit: string[], dependsOn: string[], combined: readonly CombinedBaseParent[]): string {
  const omitted = new Set(omit.map((title) => title.trim().toLowerCase()));
  const kept: string[] = [];
  let skipping: number | undefined;
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (skipping !== undefined && level <= skipping) skipping = undefined;
      if (skipping === undefined && omitted.has(heading[2]!.toLowerCase())) skipping = level;
    }
    if (skipping === undefined) kept.push(line);
  }
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const notes = [
    ...(combined.length > 1
      ? [
          `Base combinada: este PR apunta a \`${combined[0]!.branch}\` (${combined[0]!.key}) pero también trae los commits de ${combined
            .slice(1)
            .map((parent) => `${parent.key} (\`${parent.branch}\`)`)
            .join(", ")}. Al mergearse un padre, la base se recalcula y el PR cambia de base solo.`,
        ]
      : []),
    ...(dependsOn.length > 0 ? [`Depende de ${dependsOn.join(", ")}`] : []),
  ];
  return [...notes, text].join("\n\n").trim();
}
