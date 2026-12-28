import { createRuntimeRegistry } from "../agents/runtime";
import { Role } from "@clanker/api";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";
import { createAgents } from "../agents/agents";
import type { AgentRuntime } from "../agents/runtime";
import { createArtifacts } from "../artifacts/artifacts";
import { createDefs, type Defs } from "../defs/defs";
import { createFlows } from "../flows/flows";
import { openStore, type Store } from "../store/store";
import { JUGUETE_TEMPLATE } from "../testing/juguete";
import { roles } from "../template/roles";
import { installBuiltins } from "./install";

let store: Store | undefined;
afterEach(() => store?.close());

/** Solo se guardan defs: ningún paso corre. */
const unusedRuntime: AgentRuntime = {
  id: "fake",
  capabilities: { costPerTurn: true },
  start: () => Promise.reject(new Error("no se usa")),
  resume: () => Promise.reject(new Error("no se usa")),
};

/** Las acciones y los waits que citan las plantillas, con los outcomes de su diseño. */
const ACTIONS = {
  "workspace.acquire": ["ok"],
  "workspace.release": ["ok"],
  "workspace.discard": ["ok"],
  "workspace.syncBase": ["same", "rebased", "conflict"],
  "workspace.changes": ["ok", "none"],
  "recipe.check": ["ok", "fail"],
  "pr.publish": ["ok", "replan", "local"],
  "pr.pushFixups": ["ok", "route"],
  "workspace.attach": ["ok"],
  "workspace.rebase": ["clean", "conflict", "error"],
  "workspace.rebaseAbort": ["ok"],
  "workspace.commitAfterRebase": ["ok"],
  "pr.pushLease": ["draft", "ready"],
  "pr.rebaseApproval": ["proceed", "ask"],
  "council.threads": ["ok", "none"],
  "pr.botThreads": ["ok", "none"],
  "ci.failureReport": ["ok"],
  "pr.reply": ["ok"],
  "review.requestBot": ["ok", "none"],
  "review.requestDocs": ["ok", "none"],
  "stack.restack": ["ok", "conflict"],
  "stack.restackRewritten": ["ok", "conflict"],
  "chat.applyProposal": ["ok", "conflict", "stale"],
  "chat.revert": ["ok"],
  "chat.prState": ["draft", "ready", "local"],
  "pr.replay": ["ok"],
  "pr.supersede": ["draft", "ready"],
  "pr.promote": ["ok"],
  "pr.validateLocalPublish": ["ok"],
  "pr.saveLocal": ["local", "promotable"],
  "pr.applyLocalPatch": ["ok"],
  "workspace.combinedBaseMerge": ["clean", "conflict", "error"],
  "pr.requestRebase": ["ok"],
};
const WAITS = {
  "pr.botRound": ["lgtm", "findings", "failed", "again", "follow", "stuck"],
  "pr.botFollowUp": ["ready", "again", "none"],
  "pr.ci": ["ok", "fail"],
};

function setup() {
  store = openStore({ path: ":memory:" });
  const defs = createDefs({ store });
  const flows = createFlows({
    store,
    defs,
    agents: createAgents({ store, defs, runtimes: createRuntimeRegistry([unusedRuntime], {}) }),
    artifacts: createArtifacts({ store, dir: "sin-uso" }),
    roles: (id) => {
      const def = defs.resolve("role", id);
      if (!def) return undefined;
      const { modes } = Role.parse(def.body);
      return { modes: Object.fromEntries(Object.entries(modes).map(([name, { outcomes }]) => [name, { outcomes }])) };
    },
  });
  const args = z.record(z.string(), z.unknown());
  for (const [name, outcomes] of Object.entries(ACTIONS)) {
    flows.registerAction({ name, outcomes, effects: "local", args, run: () => Promise.reject(new Error("no se usa")) });
  }
  for (const [name, outcomes] of Object.entries(WAITS)) {
    flows.registerWait({ name, outcomes, args, key: () => name, match: () => undefined, probe: () => Promise.reject(new Error("no se usa")) });
  }
  return { defs, flows };
}

const builtin = (defs: Defs, kind: "role" | "flow", slug: string) =>
  defs.list(kind, { includeArchived: true }).find((d) => d.scope === "builtin" && d.slug === slug)!;

test("instala el equipo clanker-loop (sus roles, perfiles y los flujos de-issue-a-pr, pr-feedback, rebase-conflicto, rebase-conflicto-local, base-combinada-conflicto, restack-feedback, promote-local, restack, restack-rewritten, council y republish-pr) y repetirlo no suma versiones", () => {
  const { defs, flows } = setup();

  installBuiltins({ defs, flows });
  const versions = store!.events.since(0, { types: ["def.versioned"] }).length;
  installBuiltins({ defs, flows });

  expect(defs.resolve("flow", "de-issue-a-pr")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "pr-feedback")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "rebase-conflicto")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "restack-feedback")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "promote-local")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "rebase-conflicto-local")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "base-combinada-conflicto")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "restack")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "restack-rewritten")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "council")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "republish-pr")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("flow", "juguete")).toBeUndefined();
  expect(defs.resolve("flow", "de-issue-a-pr")?.body).toMatchObject({ name: "De issue a PR", description: expect.any(String) });
  expect(defs.resolve("flow", "de-issue-a-pr")?.body).not.toHaveProperty("internal");
  const internal = defs.list("flow").filter((d) => (d.body as { internal?: boolean }).internal === true).map((d) => d.slug).sort();
  expect(internal).toEqual(["apply-local-patch", "base-combinada-conflicto", "chat-aplicar", "chat-aplicar-local", "council", "pr-feedback", "promote-approved-local", "promote-local", "rebase-conflicto", "rebase-conflicto-local", "republish-pr", "restack", "restack-feedback", "restack-rewritten"]);
  expect(defs.resolve("role", "committer")).toMatchObject({ scope: "builtin" });
  expect(defs.resolve("profile", "eco")).toMatchObject({ scope: "builtin" });
  expect(store!.events.since(0, { types: ["def.versioned"] })).toHaveLength(versions);
});

test("un rol viejo de un pack no tumba la instalación: el flujo que no valida queda en los errores y valida al actualizar el rol", () => {
  const { defs, flows } = setup();
  // Un pack guardó un triage de antes de que el modo ci tuviera el outcome `unsure`.
  const stale = structuredClone(roles.triage!);
  stale.modes.ci!.outcomes = stale.modes.ci!.outcomes.filter((o) => o !== "unsure");
  defs.save({ kind: "role", slug: "triage", scope: "pack", body: stale, source: "pack" });

  const errors = installBuiltins({ defs, flows });

  expect(errors.map((e) => e.message).join("\n")).toMatch(/"pr-feedback" es inválido[\s\S]*unsure/);
  // Los roles sí quedan instalados; los flujos que no validaron conservan su versión anterior (aquí no había ninguna).
  expect(defs.resolve("role", "committer")).toMatchObject({ scope: "builtin" });

  defs.save({ kind: "role", slug: "triage", scope: "pack", body: roles.triage!, source: "pack" });
  expect(installBuiltins({ defs, flows })).toEqual([]);
  expect(defs.resolve("flow", "pr-feedback")).toMatchObject({ scope: "builtin" });
});

test.each([
  ["role", "juguete"],
  ["flow", "juguete"],
  ["role", "committer"],
  ["flow", "pr-feedback"],
] as const)("con su %s %s archivado, el arranque deja esa plantilla fuera en vez de lanzar", (kind, slug) => {
  const { defs, flows } = setup();
  const extra = [JUGUETE_TEMPLATE];
  installBuiltins({ defs, flows, extra });
  defs.archive(kind, builtin(defs, kind, slug).id, "ui");

  expect(() => installBuiltins({ defs, flows, extra })).not.toThrow();
  expect(builtin(defs, kind, slug).archivedAt).not.toBeNull();
  expect(defs.resolve(kind, slug)).toBeUndefined();
});
