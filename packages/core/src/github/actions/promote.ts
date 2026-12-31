import { APPROVE_LOCAL_PUBLISH, DecisionId, type PrRef, type RepoId, type RunId } from "@clanker/api";
import { and, eq, inArray, ne } from "drizzle-orm";
import * as z from "zod";
import type { Connections } from "../../connections/connections";
import { PermanentActionError, type ActionDef } from "../../flows/catalog";
import { combinedBases, decisions, localPublishRequests, prParents, pullRequests, runs, workspaces as workspacesTable } from "../../store/schema";
import type { Store } from "../../store/store";
import type { RepoConfig } from "../../repos/repos";
import { WorkspaceOutput, type Workspaces } from "../../workspaces/workspaces";
import { prById } from "../pr-rows";
import { localPublishFingerprint } from "../local-publish";
import { pushOrThrow } from "./push";
import type { Packs } from "../../packs/packs";
import { publishScreenshots } from "../screenshots";
import { assignOrNote, findOpenPull, openPull, type Pull } from "./pulls";

export interface PrPromoteDeps {
  packs?: Packs;
  store: Store;
  workspaces: Workspaces;
  repoConfig: (repoId: RepoId) => RepoConfig;
  connections: Pick<Connections, "githubClient">;
}

const PromoteArgs = z.object({
  /** El worktree de la branch del PR local (`workspace.acquire`): de ahí sale el push. */
  ws: WorkspaceOutput,
  /** La fila `local` de `pull_requests`. */
  prId: z.string().min(1),
  /** La base del PR en GitHub; por defecto la `base_ref` de la fila (la branch por defecto tras un restack). */
  base: z.string().min(1).nullish(),
  approval: DecisionId.nullish(),
});
const ApprovedArgs = PromoteArgs.required({ approval: true }).extend({ approval: DecisionId });

/** No corre la receta de una revisión distinta de la que la persona aprobó. */
export function prValidateLocalPublishAction(deps: Pick<PrPromoteDeps, "store" | "workspaces" | "repoConfig">): ActionDef<typeof ApprovedArgs> {
  return {
    name: "pr.validateLocalPublish",
    args: ApprovedArgs,
    outcomes: ["ok"],
    effects: "local",
    async run({ ws, prId, base, approval }, ctx) {
      const row = prById(deps.store.db, prId);
      if (!row || row.state !== "local") throw staleApproval();
      const { remote } = deps.repoConfig(row.repoId);
      const { head } = await validateApproval(deps, { row, remote, ws, approval, runId: ctx.runId, target: base ?? row.baseRef });
      return { outcome: "ok", output: { head } };
    },
  };
}

async function validateApproval(
  { store, workspaces }: Pick<PrPromoteDeps, "store" | "workspaces">,
  { row, remote, ws, approval, runId, target }: {
    row: NonNullable<ReturnType<typeof prById>>;
    remote: RepoConfig["remote"];
    ws: z.infer<typeof WorkspaceOutput>;
    approval: DecisionId;
    runId: RunId;
    target: string;
  },
) {
  const requested = store.db.select({ fingerprint: localPublishRequests.fingerprint, resolution: decisions.resolution }).from(localPublishRequests)
    .innerJoin(decisions, eq(decisions.id, localPublishRequests.decisionId))
    .where(and(eq(localPublishRequests.decisionId, approval), eq(localPublishRequests.prId, row.id),
      eq(decisions.status, "answered"), eq(decisions.resolvedBy, "ui"), eq(decisions.runId, runId))).get();
  const workspace = store.db.select().from(workspacesTable).where(eq(workspacesTable.id, ws.workspaceId)).get();
  if (!requested || requested.resolution?.option !== APPROVE_LOCAL_PUBLISH || !remote || !row.owned ||
      target !== row.baseRef || row.headRef !== ws.branch || workspace?.holderRunId !== runId ||
      workspace.repoId !== row.repoId || workspace.path !== ws.path || workspace.branch !== row.headRef ||
      workspace.fencingToken !== ws.fencingToken) throw staleApproval();
  const head = await workspaces.git(ws, "rev-parse", "HEAD");
  if (requested.fingerprint !== localPublishFingerprint(row, remote, head)) throw staleApproval();
  if (await workspaces.git(ws, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new PermanentActionError("El PR tiene cambios sin commitear. Revísalos antes de solicitar la publicación otra vez.");
  }
  return { head };
}

function staleApproval() {
  return new PermanentActionError("El PR o su destino cambió desde la aprobación. Revisa el PR y solicita la publicación otra vez.");
}

/**
 * `pr.promote { ws, prId, base? }` (stacks locales): publica en GitHub un PR que vivía solo en la máquina (fila
 * `local` de `pull_requests`). Dos etapas con `ctx.once`, como `pr.publish`: `push` (con lease; la branch no está en el
 * remoto, `remote_sha` NULL) y `pr` (busca el PR abierto de la branch o abre uno draft con el `title` y `body`
 * guardados, y lo asigna a la cuenta). La fila es la misma: pasa a `open` con `number` y `node_id`, y conserva
 * `id`, issue, corrida y `pr_parents`. Emite `pr.opened`. Un PR que ya no es `local` (un reintento después de
 * guardarlo) devuelve lo que ya está.
 *
 * Outcome `ok`, output `{ pr, url, head }`, igual que `pr.publish`.
 */
export function prPromoteAction(deps: PrPromoteDeps): ActionDef<typeof PromoteArgs> {
  const { store, workspaces } = deps;
  return {
    name: "pr.promote",
    args: PromoteArgs,
    outcomes: ["ok"],
    effects: "remote",
    async run({ ws, prId, base, approval }, ctx) {
      const row = prById(store.db, prId);
      if (!row) throw new PermanentActionError(`No existe el PR ${prId}.`);
      const { remote } = deps.repoConfig(row.repoId);
      if (!remote) throw new PermanentActionError(`El repo ${row.repoId} no tiene remoto configurado: no se puede publicar ${row.headRef}.`);
      if (row.headRef !== ws.branch) throw new PermanentActionError(`El worktree es de ${ws.branch} y el PR ${prId} de ${row.headRef}.`);
      if (row.state !== "local" && row.state !== "open") {
        throw new PermanentActionError(`El PR ${prId} (${row.headRef}) ya está ${row.state}: no hay nada que publicar.`);
      }
      const [owner = "", name = ""] = remote.repo.split("/");
      const target = base ?? row.baseRef;
      const approvedHead = approval
        ? (await validateApproval(deps, { row, remote, ws, approval, runId: ctx.runId, target })).head
        : undefined;

      const head = await ctx.once("push", async () => {
        await pushOrThrow(workspaces, ws, remote.account, approvedHead ? { council: true, expectedHead: approvedHead } : { council: false });
        return approvedHead ?? workspaces.git(ws, "rev-parse", "HEAD");
      });

      const pull = await ctx.once("pr", async () => {
        workspaces.validate(ws);
        const client = deps.connections.githubClient(remote.account);
        const existing = await findOpenPull(client, owner, name, row.headRef);
        if (approvedHead && existing && existing.head.sha !== approvedHead) {
          throw new PermanentActionError(`${row.headRef} ya tiene un PR en GitHub con otra punta; revísalo antes de volver a publicar.`);
        }
        const workspace = store.db.select().from(workspacesTable).where(eq(workspacesTable.id, ws.workspaceId)).get();
        const demo = !existing && workspace?.repoId === row.repoId && deps.packs?.packFor({ githubOrg: owner }).conventions.pr?.screenshots?.[name]
          ? await ctx.once("screenshots", () => publishScreenshots(client, owner, name, workspace.path)) : "";
        const pull = existing ?? (await openPull(client, owner, name, { title: row.title ?? row.headRef, body: (row.body ?? "") + demo, head: row.headRef, base: target, draft: true }));
        record(store, { prId, repoId: row.repoId, repo: remote.repo, pull, base: target, runId: ctx.runId });
        if (!existing) await assignOrNote(store, client, ctx.runId, { owner, repo: name, number: pull.number, assignee: remote.account });
        return pull;
      });

      const pr: PrRef = { account: remote.account, repo: remote.repo, number: pull.number };
      return { outcome: "ok", output: { pr, url: pull.html_url, head } };
    },
  };
}

/**
 * La fila local pasa a ser la del PR de GitHub. Si Watch ya lo había descubierto (la búsqueda de tus PRs abiertos)
 * hay otra fila con ese número, sin `owned`: se borra y la local queda como la del PR. Emite `pr.opened` solo la
 * primera vez.
 */
function record(store: Store, { prId, repoId, repo, pull, base, runId }: { prId: string; repoId: RepoId; repo: string; pull: Pull; base: string; runId: RunId }): void {
  store.tx(({ db, emit }) => {
    const current = db.select().from(pullRequests).where(eq(pullRequests.id, prId)).get();
    if (!current || current.state !== "local") return;
    db.delete(pullRequests).where(and(eq(pullRequests.repoId, repoId), eq(pullRequests.number, pull.number), ne(pullRequests.id, prId), eq(pullRequests.owned, false))).run();
    db.update(pullRequests)
      .set({ number: pull.number, nodeId: pull.node_id, state: pull.state, isDraft: pull.draft, headSha: pull.head.sha, baseRef: base, headChangedAt: Date.now() })
      .where(eq(pullRequests.id, prId))
      .run();
    const projectId = current.runId ? db.select({ id: runs.projectId }).from(runs).where(eq(runs.id, current.runId)).get()?.id : undefined;
    emit({
      type: "pr.opened",
      origin: "core",
      runId,
      ...(projectId && { projectId }),
      subject: { type: "pr", id: prId },
      payload: { repo, number: pull.number, url: pull.html_url },
    });
  });
}

const SaveLocalArgs = z.object({ ws: WorkspaceOutput, prId: z.string().min(1) });

/**
 * `pr.saveLocal { ws, prId }` (stacks locales): un PR local que se rebaseó en la máquina (`rebase-conflicto-local`)
 * guarda su punta y su base en la fila, sin push. Cuelga del PR (abierto o local) cuya branch es la base nueva, y de
 * ninguno si quedó sobre la branch por defecto.
 *
 * Outcomes: `local` (sigue apilado) y `promotable` (quedó sobre la branch por defecto: ya se puede publicar). Output
 * `{ prId, branch, base, head }`.
 */
export function prSaveLocalAction(deps: Pick<PrPromoteDeps, "store" | "workspaces" | "repoConfig">): ActionDef<typeof SaveLocalArgs> {
  const { store, workspaces } = deps;
  return {
    name: "pr.saveLocal",
    args: SaveLocalArgs,
    outcomes: ["local", "promotable"],
    effects: "local",
    async run({ ws, prId }) {
      const row = prById(store.db, prId);
      if (!row || row.state !== "local") throw new PermanentActionError(`El PR ${prId} no es un PR local: no hay nada que guardar.`);
      const workspace = store.db.select({ baseRef: workspacesTable.baseRef }).from(workspacesTable).where(eq(workspacesTable.id, ws.workspaceId)).get();
      if (!workspace) throw new PermanentActionError(`No existe el workspace ${ws.workspaceId}.`);
      // Sobre una base combinada, el PR cuelga de sus padres que siguen vivos y su base es el primero.
      const combined = store.db
        .select({ parents: combinedBases.parents })
        .from(combinedBases)
        .where(and(eq(combinedBases.repoId, row.repoId), eq(combinedBases.branch, workspace.baseRef), ne(combinedBases.status, "dissolved")))
        .get();
      const head = await workspaces.git(ws, "rev-parse", "HEAD");
      const base = store.tx(({ db, emit }) => {
        const branches = combined ? combined.parents.map((p) => p.branch) : [workspace.baseRef];
        const parents = db
          .select({ id: pullRequests.id, headRef: pullRequests.headRef })
          .from(pullRequests)
          .where(and(eq(pullRequests.repoId, row.repoId), inArray(pullRequests.headRef, branches), inArray(pullRequests.state, ["open", "local"])))
          .all();
        const base = combined ? (branches.find((b) => parents.some((p) => p.headRef === b)) ?? deps.repoConfig(row.repoId).defaultBranch) : workspace.baseRef;
        db.update(pullRequests).set({ baseRef: base, headSha: head, headChangedAt: Date.now() }).where(eq(pullRequests.id, prId)).run();
        db.delete(prParents).where(eq(prParents.childId, prId)).run();
        for (const parent of parents) db.insert(prParents).values({ childId: prId, parentId: parent.id }).run();
        emit({ type: "pr.changed", origin: "core", subject: { type: "pr", id: prId }, payload: {} });
        return base;
      });
      const promotable = base === deps.repoConfig(row.repoId).defaultBranch;
      return { outcome: promotable ? "promotable" : "local", output: { prId, branch: row.headRef, base, head } };
    },
  };
}
