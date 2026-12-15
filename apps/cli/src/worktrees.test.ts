import type { Client, Worktree, WorktreeRemoval } from "@clanker/api";
import { describe, expect, test, vi } from "vitest";
import type { CliContext } from "./command";
import { worktreesClean, worktreesList } from "./worktrees";

const base = { repoId: "repo_00000000000000000000000001", repo: "pacioli", runId: null, archivedAt: null } as const;
const merged: Worktree = { ...base, id: "ws_00000000000000000000000001", branch: "ba-1-listo", path: "/w/1", state: "archived", archivedAt: 1, pr: { number: 10, state: "closed" }, blocked: null };
const dirty: Worktree = { ...base, id: "ws_00000000000000000000000002", branch: "ba-2-sucio", path: "/w/2", state: "archived", archivedAt: 1, pr: { number: 11, state: "merged" }, blocked: "tiene cambios sin commitear" };
const open: Worktree = { ...base, id: "ws_00000000000000000000000003", branch: "ba-3-abierto", path: "/w/3", state: "idle", pr: { number: 12, state: "open" }, blocked: null };

function ctx(repos: Record<string, unknown>) {
  const out: string[] = [];
  const context: CliContext = {
    client: () => Promise.resolve({ repos } as unknown as Client),
    mcpEndpoint: () => Promise.reject(new Error("no")),
    write: (line) => out.push(line),
    readFile: () => "",
    sleep: () => Promise.resolve(),
    signal: new AbortController().signal,
  };
  return { context, out };
}

const removed = (ids: string[]): WorktreeRemoval[] => ids.map((id) => ({ id: id as Worktree["id"], outcome: "removed", reason: null }));

describe("clanker worktrees", () => {
  test("list muestra el estado, el PR y si se puede borrar", async () => {
    const { context, out } = ctx({ worktrees: () => Promise.resolve([merged, dirty, open]) });
    await worktreesList.run([], context);

    const text = out.join("\n");
    expect(text).toContain("ba-1-listo");
    expect(text).toMatch(/ba-2-sucio\s+terminado\s+#11 mergeado\s+no: tiene cambios sin commitear/);
    expect(text).toMatch(/ba-3-abierto\s+libre\s+#12 abierto\s+sí/);
  });

  test("clean sin ids borra solo los terminados que se pueden borrar y avisa los que se conservan", async () => {
    const removeWorktrees = vi.fn(({ ids }: { ids: string[] }) => Promise.resolve(removed(ids)));
    const { context, out } = ctx({ worktrees: () => Promise.resolve([merged, dirty, open]), removeWorktrees });

    await worktreesClean.run([], context);

    expect(removeWorktrees).toHaveBeenCalledWith({ ids: [merged.id] });
    expect(out).toEqual(["Se conserva pacioli/ba-2-sucio: tiene cambios sin commitear.", "Borrado pacioli/ba-1-listo.", "1 de 1 borrados."]);
  });

  test("clean con ids borra esos aunque su PR siga abierto; --dry-run no borra nada", async () => {
    const removeWorktrees = vi.fn(({ ids }: { ids: string[] }) => Promise.resolve(removed(ids)));
    const { context, out } = ctx({ worktrees: () => Promise.resolve([merged, dirty, open]), removeWorktrees });

    await worktreesClean.run([open.id, "--dry-run"], context);
    expect(removeWorktrees).not.toHaveBeenCalled();
    expect(out).toEqual(["Se borraría pacioli/ba-3-abierto (#12 abierto)."]);

    await worktreesClean.run([open.id], context);
    expect(removeWorktrees).toHaveBeenCalledWith({ ids: [open.id] });
    await expect(worktreesClean.run(["otro"], context)).rejects.toThrow("Uso: clanker worktrees clean");
  });
});
