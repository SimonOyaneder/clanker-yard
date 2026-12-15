import { WorkspaceId, type Worktree, type WorktreeRemoval } from "@clanker/api";
import type { Command } from "./command";
import { formatTable } from "./format";

const STATE: Record<Worktree["state"], string> = { creating: "creándose", leased: "en uso", idle: "libre", archived: "terminado" };
const PR_STATE: Record<NonNullable<Worktree["pr"]>["state"], string> = { open: "abierto", closed: "cerrado", merged: "mergeado", local: "local" };
const prOf = (w: Worktree) => (w.pr === null ? "sin PR" : `${w.pr.number === null ? "local" : `#${w.pr.number}`} ${PR_STATE[w.pr.state]}`);

/** `clanker worktrees list`: los worktrees del core, con su PR y si se pueden borrar. */
export const worktreesList: Command = {
  usage: "clanker worktrees list [--json]",
  async run(args, ctx) {
    const worktrees = await (await ctx.client()).repos.worktrees();
    if (args.includes("--json")) return ctx.write(JSON.stringify(worktrees, null, 2));
    if (worktrees.length === 0) return ctx.write("Sin worktrees.");
    ctx.write(formatTable([["Id", "Repo", "Branch", "Estado", "PR", "Se puede borrar"], ...worktrees.map((w) => [w.id, w.repo, w.branch, STATE[w.state], prOf(w), w.blocked === null ? "sí" : `no: ${w.blocked}`])]));
  },
};

/**
 * `clanker worktrees clean`: borra los terminados (su PR se mergeó o cerró y aún no se borran solos), o los `ws_...`
 * que se pasen aunque su PR siga abierto. Con `--dry-run` solo dice cuáles borraría.
 */
export const worktreesClean: Command = {
  usage: "clanker worktrees clean [<ws_...> ...] [--dry-run]",
  async run(args, ctx) {
    const dryRun = args.includes("--dry-run");
    const named = args.filter((a) => a !== "--dry-run");
    const ids = named.map((a) => WorkspaceId.safeParse(a));
    if (ids.some((id) => !id.success)) throw new Error(`Uso: ${this.usage}`);
    const client = await ctx.client();
    const worktrees = await client.repos.worktrees();
    const chosen = named.length > 0 ? worktrees.filter((w) => named.includes(w.id)) : worktrees.filter((w) => w.state === "archived");
    const removable = chosen.filter((w) => w.blocked === null);
    for (const w of chosen.filter((c) => c.blocked !== null)) ctx.write(`Se conserva ${w.repo}/${w.branch}: ${w.blocked}.`);
    if (removable.length === 0) return ctx.write(named.length > 0 ? "Nada que borrar." : "No hay worktrees terminados que borrar.");
    if (dryRun) {
      for (const w of removable) ctx.write(`Se borraría ${w.repo}/${w.branch} (${prOf(w)}).`);
      return;
    }
    const result: WorktreeRemoval[] = await client.repos.removeWorktrees({ ids: removable.map((w) => w.id) });
    const byId = new Map(removable.map((w) => [w.id, w]));
    for (const r of result) {
      const w = byId.get(r.id);
      const name = w ? `${w.repo}/${w.branch}` : r.id;
      if (r.outcome === "removed") ctx.write(`Borrado ${name}.`);
      else if (r.outcome === "kept") ctx.write(`Se conserva ${name}: ${r.reason ?? "sin motivo"}.`);
    }
    ctx.write(`${result.filter((r) => r.outcome === "removed").length} de ${removable.length} borrados.`);
  },
};
