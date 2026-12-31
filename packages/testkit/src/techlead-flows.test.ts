import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileJsonSchema, isEventOf, Role, type RunId } from "@clanker/api";
import {
  clankerLoopTemplate,
  createAgents,
  createArtifacts,
  createConnections,
  createDefs,
  createFileSecrets,
  createFlows,
  createPacks,
  createPrs,
  createRecipes,
  createSlots,
  createWorkspaces,
  openStore,
  prPushFixupsAction,
  prReplyAction,
  prWaits,
  reviewRequestBotAction,
  workspaceAcquireAction,
  workspaceChangesAction,
  workspaceSyncBaseAction,
  type Flows,
  type RunView,
  type Store,
  createRuntimeRegistry,
} from "@clanker/core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createFakeRuntime } from "./fake-runtime";
import { registerFlowStubs, type FlowStubsOptions } from "./flow-stubs";
import { tempGitRepo } from "./git";
import { startGitHubSim } from "./github-sim";

// Las plantillas de flujo de "equipo clanker-loop" (`de-issue-a-pr` y `pr-feedback`) con los roles de la
// plantilla, el runtime fake y acciones y waits stub: lo que ninguna implementación real todavía cubre.
// `pr.reply` y `review.requestBot` son las reales, contra el GitHub simulado (`startGitHubSim`) con un pack
// que tiene bot de review: el PR de los stubs (`acme/web#1`) existe ahí.

const fixtures = (...names: string[]) => names.map((name) => join(dirname(fileURLToPath(import.meta.url)), "../fixtures/runs/de-issue-a-pr", name));
const { flows: templates } = clankerLoopTemplate;

// El flujo simula los pushes. Todos los casos leen la misma rama y cada uno tiene su propio GitHubSim.
let origin: ReturnType<typeof tempGitRepo>;
beforeAll(() => {
  origin = tempGitRepo({ remote: true, branches: { "cla-1": [{ message: "feat: algo", files: { "b.txt": "b\n" } }] } });
});
afterAll(() => origin.cleanup());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface SetupOptions extends FlowStubsOptions {
  fixtures?: string[];
  /** Registra las acciones reales que ya existen en el core en lugar de sus stubs. */
  real?: boolean;
  /**
   * Registra `pr.botRound` y `pr.ci` reales sobre el GitHub simulado en lugar de sus stubs. Las reviews
   * del bot que ya hay en el PR son anteriores a la petición, así que no cuentan: el bot da LGTM apenas
   * `review.requestBot` le pide la review.
   */
  waits?: boolean;
}

const BOT = "review-bot[bot]";
const PACK = {
  id: "acme",
  version: 1,
  activate: { githubOrgs: ["acme"] },
  reviewBot: {
    logins: [BOT],
    request: { type: "comment", body: "/review" },
    lgtm: { reviewState: "APPROVED" },
    resolvableAuthors: [BOT],
  },
  conventions: { commentPrefix: "[clanker] " },
};

async function setup(options: SetupOptions = {}) {
  const store = openStore({ path: ":memory:" });
  const dir = mkdtempSync(join(tmpdir(), "clanker-techlead-"));

  const sim = await startGitHubSim({ origin, repo: "acme/web", account: "acme", token: "ghp_acme", bot: BOT });
  const connections = createConnections({ store, secrets: createFileSecrets({ dir: join(dir, "secrets") }), github: { baseUrl: sim.baseUrl } });
  await connections.connect({ provider: "github", account: "acme", scopes: [], token: "ghp_acme" }, "core");
  const defs = createDefs({ store });
  const packs = createPacks({ defs });
  mkdirSync(join(dir, "pack"));
  writeFileSync(join(dir, "pack", "pack.json"), JSON.stringify(PACK));
  await packs.load(join(dir, "pack"));
  const pr = sim.openPr({ head: "cla-1", draft: true });

  const runtime = createFakeRuntime({ fixtures: options.fixtures ?? [], speed: Infinity });
  const agents = createAgents({ store, defs, runtimes: createRuntimeRegistry([runtime], {}) });
  for (const [slug, body] of Object.entries(clankerLoopTemplate.roles)) {
    defs.save({ kind: "role", slug, scope: "builtin", body, source: "import" });
  }
  defs.save({ kind: "profile", slug: "eco", scope: "builtin", body: clankerLoopTemplate.profiles.eco!, source: "import" });
  const artifacts = createArtifacts({ store, dir: join(dir, "artifacts") });
  const flows = createFlows({
    store,
    defs,
    agents,
    artifacts,
    roles: (id) => {
      const def = defs.resolve("role", id);
      if (!def) return undefined;
      const { modes } = Role.parse(def.body);
      return {
        modes: Object.fromEntries(
          Object.entries(modes).map(([name, m]) => [name, { outcomes: m.outcomes, payload: m.payload ? compileJsonSchema(m.payload) : undefined }]),
        ),
      };
    },
    workspaceOf: () => ({ path: dir, base: "main" }),
  });
  const unusedRepos = () => {
    throw new Error("no se usa");
  };
  const workspaces = createWorkspaces({
    store,
    dataDir: join(dir, "workspaces"),
    repoConfig: unusedRepos,
    identityOf: async () => ({ name: "Test", email: "test@clanker.invalid" }),
  });
  // Los tests que recorren `pr.pushFixups` (publicar un PR de verdad y empujarle fixups) corren en `techlead-e2e.test.ts`.
  flows.registerAction(prPushFixupsAction({ store, workspaces, repoConfig: unusedRepos, prs: createPrs({ connections, packs }) }));
  flows.registerAction(prReplyAction({ connections, packs, pause: () => Promise.resolve() }));
  const requestBot = reviewRequestBotAction({ connections, packs });
  flows.registerAction(
    options.waits
      ? {
          ...requestBot,
          run: async (args, ctx) => {
            const result = await requestBot.run(args, ctx);
            pr.botLgtm();
            return result;
          },
        }
      : requestBot,
  );
  const skip = [...(options.skip ?? [])];
  if (options.waits) {
    for (const wait of Object.values(prWaits(createPrs({ connections, packs })))) flows.registerWait(wait);
    skip.push("pr.botRound", "pr.botFollowUp", "pr.ci");
  }
  if (options.real) {
    flows.registerAction(workspaceAcquireAction(workspaces));
    flows.registerAction(workspaceSyncBaseAction(workspaces));
    flows.registerAction(workspaceChangesAction(workspaces));
    flows.registerAction(createRecipes({ store, defs, workspaces, artifacts, slots: createSlots({ store }) }).checkAction);
    skip.push("workspace.acquire", "workspace.changes", "workspace.syncBase", "recipe.check");
  }
  const stubs = registerFlowStubs(flows, { script: options.script, skip, outputs: options.outputs });
  cleanups.push(async () => {
    await flows.close();
    await sim.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { flows, store, stubs, pr };
}

/** Guarda `pr-feedback` y después `de-issue-a-pr`, que lo llama. */
function saveTemplates(flows: Flows) {
  return [flows.save(templates["pr-feedback"]!, { scope: "builtin", source: "import" }), flows.save(templates["de-issue-a-pr"]!, { scope: "builtin", source: "import" })];
}

function finished(store: Store, runId: RunId): Promise<void> {
  const filter = { runId, types: ["run.finished" as const, "run.parked" as const] };
  return new Promise((resolve) => {
    if (store.events.since(0, filter).length > 0) return resolve();
    const off = store.events.subscribe(() => {
      off();
      resolve();
    }, filter);
  });
}

async function runTechlead(flows: Flows, store: Store, params: Record<string, unknown> = {}) {
  const runId = flows.start("de-issue-a-pr", { type: "issue", id: "CLA-1" }, { repo: "rep_1", base: "main", branch: "cla-1", ...params }, { profile: "eco" });
  await finished(store, runId);
  return { runId, run: flows.getRun(runId), nodes: topLevel(flows.getRun(runId)) };
}

/** Los nodos que recorrió la corrida, sin las ramas de un parallel (`rv-*`, `lr-*`). */
const topLevel = (run: RunView) => run.steps.map((s) => s.nodeId).filter((id) => !/^(rv|lr)-/.test(id));

const notes = (store: Store, runId: RunId) =>
  store.events.since(0, { types: ["decision.opened"] }).filter((e) => e.runId === runId).map((e) => (e.payload as { title: string }).title);

const gateBody = (store: Store, runId: RunId) =>
  store.db.$client.prepare("select body from decisions where run_id = ? and kind = 'gate' and status = 'pending'").get(runId)?.body;

describe("validación", () => {
  test.each([false, true])("las dos plantillas validan y se guardan (acciones y waits reales donde existen: %s)", async (real) => {
    const { flows } = await setup({ real, waits: real });

    const saved = saveTemplates(flows);

    expect(saved.map((s) => [s.version, s.warnings.map((w) => w.path)])).toEqual([[1, []], [1, ["nodes.plan-decision", "nodes.no-changes", "nodes.checks-exhausted", "nodes.reviews-exhausted"]]]);
  });

  test("de-issue-a-pr pide pr-feedback: sin él no valida", async () => {
    const { flows } = await setup();

    expect(flows.validate(templates["de-issue-a-pr"]).errors).toContainEqual({ path: "nodes.feedback.flow", message: 'el flujo "pr-feedback" no existe' });
  });

  test.each([false, true])("council valida, es de mantenimiento y no pide ni bot ni squash (acciones y waits reales donde existen: %s)", async (real) => {
    const { flows } = await setup({ real, waits: real });

    const saved = flows.save(templates.council!, { scope: "builtin", source: "import" });

    expect([saved.version, saved.warnings]).toEqual([1, []]);
    const { trigger, lane, nodes } = templates.council!;
    expect([trigger, lane]).toEqual([{ type: "pr.comment" }, "maintenance"]);
    const actions = Object.values(nodes).flatMap((node) => (node.type === "action" ? [node.action] : []));
    expect(actions).toEqual(["workspace.attach", "council.threads", "recipe.check", "pr.pushFixups", "pr.reply", "ci.failureReport"]);
  });

  test("params con 3 rondas por defecto y maxSteps 200", () => {
    const { params, limits } = templates["de-issue-a-pr"]!;

    expect(params).toMatchObject({ reviewRounds: { default: 3 }, checkRounds: { default: 3 }, externalRounds: { default: 3 } });
    expect(limits).toEqual({ maxCostUsd: null, maxSteps: 200 });
    expect(templates["pr-feedback"]!.params).toMatchObject({ externalRounds: { default: 3 } });
  });
});

describe("de-issue-a-pr con el runtime fake", () => {
  test.each([
    ["covered", "done"],
    ["needs-decision", "parked"],
  ])("un plan %s no implementa ni publica", async (outcome, status) => {
    const { flows, store, stubs } = await setup({ fixtures: fixtures("plan-doubt", `plan-${outcome}`) });
    saveTemplates(flows);

    const { run, nodes } = await runTechlead(flows, store);

    expect(run.status).toBe(status);
    expect(nodes).toEqual(["ws", "plan", "plan-check", ...(status === "parked" ? ["plan-decision"] : [])]);
    if (status === "parked") {
      expect(gateBody(store, run.id)).toContain("Falta decidir el contrato del consumidor anterior");
      expect(gateBody(store, run.id)).toContain("Terminar sin implementar");
    }
    expect(stubs.calls["pr.publish"]).toBeUndefined();
  });

  test("camino feliz: de la issue al PR draft, con el bot en LGTM y el CI verde", async () => {
    const { flows, store, stubs, pr } = await setup({ fixtures: fixtures("base", "reviews-ok") });
    saveTemplates(flows);

    const { runId, run, nodes } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "done", outcome: "done", rounds: {} });
    expect(nodes).toEqual(["ws", "plan", "plan-check", "implement", "sync", "changes", "checks", "reviews", "commit", "publish", "feedback"]);
    // plan-check solo corre si el plan trae dudas de la issue.
    expect(run.steps.find((s) => s.nodeId === "plan-check")).toMatchObject({ status: "done", outcome: "skipped" });
    expect(stubs.calls["pr.publish"]).toEqual([expect.objectContaining({ draft: true, plan: expect.objectContaining({ pr: expect.any(Object) }) })]);
    expect(notes(store, runId)).toEqual([]);

    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    expect(feedback).toMatchObject({ flow: { slug: "pr-feedback" }, outcome: "done", status: "done" });
    expect(flows.getRun(feedback!.id).steps.map((s) => [s.nodeId, s.outcome])).toEqual([
      ["bot-req", "ok"],
      ["bot-wait", "lgtm"],
      ["docs-req", "none"],
      ["ci-wait", "ok"],
      ["ci-bots", "none"],
    ]);
    expect(feedback!.params).toMatchObject({ externalRounds: 3, pr: { repo: "acme/web", number: 1 } });
    // `review.requestBot` es la real: le pidió review al bot del pack con su comando.
    expect(pr.node().comments.map((c) => c.body.split("\n")[0])).toEqual(["/review"]);
  });

  test("un dev que no cambia nada pregunta con su motivo, sin checks ni reviews ni publicar; al reintentar sigue el flujo", async () => {
    const { flows, store, stubs } = await setup({ fixtures: fixtures("base", "reviews-ok"), script: { "workspace.changes": ["none"] } });
    saveTemplates(flows);

    const { runId, run, nodes } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "parked", parkReason: "gate" });
    expect(nodes).toEqual(["ws", "plan", "plan-check", "implement", "sync", "changes", "no-changes"]);
    expect(stubs.calls["recipe.check"]).toBeUndefined();
    const session = store.db.$client
      .prepare("select s.report from agent_sessions s join step_usage u on u.session_id = s.id join step_runs r on r.id = u.step_run_id where r.run_id = ? and r.node_id = 'implement'")
      .get(runId) as { report: string };
    expect(gateBody(store, runId)).toContain((JSON.parse(session.report) as { summary: string }).summary);

    const gate = store.db.$client.prepare("select id from decisions where run_id = ? and kind = 'gate'").get(runId) as { id: string };
    flows.resolveGate(gate.id as never, "retry", "ui");
    await vi.waitFor(() => expect(flows.getRun(runId).status).toBe("done"), { timeout: 10_000 });
    expect(topLevel(flows.getRun(runId)).slice(6, 11)).toEqual(["no-changes", "implement", "sync", "changes", "checks"]);
    expect(stubs.calls["pr.publish"]).toHaveLength(1);
  });

  test("un PR local termina en done con una nota y sin feedback", async () => {
    const { flows, store, stubs, pr } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "pr.publish": ["local"] },
    });
    saveTemplates(flows);

    const { runId, run, nodes } = await runTechlead(flows, store, { base: "cla-0" });

    expect(run).toMatchObject({ status: "done", outcome: "done" });
    expect(nodes).toEqual(["ws", "plan", "plan-check", "implement", "sync", "changes", "checks", "reviews", "commit", "publish"]);
    expect(run.steps.find((s) => s.nodeId === "publish")).toMatchObject({ status: "done", outcome: "local" });
    expect(notes(store, runId)).toEqual(["PR local: se publica cuando se mergee su base"]);
    expect(flows.listRuns().filter((r) => r.parentRunId === runId)).toEqual([]);
    expect(stubs.calls["pr.botRound"]).toBeUndefined();
    expect(stubs.calls["pr.ci"]).toBeUndefined();
    expect(pr.node().comments).toEqual([]);
  });

  test("dependsOn de los params llega a pr.publish y sin él va vacío", async () => {
    const { flows, store, stubs } = await setup({ fixtures: fixtures("base", "reviews-ok") });
    saveTemplates(flows);

    await runTechlead(flows, store);
    await runTechlead(flows, store, { dependsOn: ["api#12"] });

    expect(stubs.calls["pr.publish"]!.map((call) => (call as { dependsOn: unknown }).dependsOn)).toEqual([[], ["api#12"]]);
  });

  test("con reviews agotadas se publica solo si alguien acepta los hallazgos abiertos", async () => {
    const { flows, store, stubs } = await setup({ fixtures: fixtures("base", "reviews-changes") });
    saveTemplates(flows);

    const { runId, run, nodes } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "parked", rounds: { review: 3 } });
    // Tres rondas de fix (cada una con sus checks y sus reviews) y la cuarta pasada de reviews se agota.
    expect(nodes).toEqual([
      "ws", "plan", "plan-check", "implement", "sync", "changes", "checks",
      ...["reviews", "fix", "checks", "reviews", "fix", "checks", "reviews", "fix", "checks", "reviews"],
      "reviews-exhausted",
    ]);
    expect(run.steps.filter((s) => s.nodeId === "reviews").map((s) => s.outcome)).toEqual(["changes", "changes", "changes", "changes"]);
    expect(stubs.calls["pr.publish"]).toBeUndefined();
    const decision = store.events.since(0, { runId }).find((e) => isEventOf(e, "decision.opened"));
    if (!decision || !isEventOf(decision, "decision.opened")) throw new Error("No se abrió la decisión de review");
    expect(gateBody(store, runId)).toContain("app/models/transfer.rb:42: Falta validar el monto");
    flows.resolveGate(decision.payload.decisionId, "continue", "ui");
    await vi.waitFor(() => expect(flows.getRun(runId).status).toBe("done"), { timeout: 10_000 });
    expect(stubs.calls["workspace.syncBase"]).toHaveLength(1);
    expect(stubs.calls["pr.publish"]).toHaveLength(1);
  });

  test("reviewRounds del proyecto pisa el default sin tocar el flujo", async () => {
    const { flows, store } = await setup({ fixtures: fixtures("base", "reviews-changes") });
    saveTemplates(flows);

    const { run } = await runTechlead(flows, store, { reviewRounds: 1 });

    expect(run).toMatchObject({ status: "parked", rounds: { review: 1 } });
    expect(run.steps.filter((s) => s.nodeId === "fix")).toHaveLength(1);
  });

  test("los checks agotados se pueden detener sin publicar", async () => {
    const { flows, store, stubs } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "recipe.check": ["fail", "fail", "fail", "fail"] },
    });
    saveTemplates(flows);

    const { runId, run, nodes } = await runTechlead(flows, store, { checkRounds: 3 });

    expect(run.status).toBe("parked");
    expect(nodes.slice(-8)).toEqual(["checks", "fix", "checks", "fix", "checks", "fix", "checks", "checks-exhausted"]);
    const decision = store.events.since(0, { runId }).find((e) => isEventOf(e, "decision.opened"));
    if (!decision || !isEventOf(decision, "decision.opened")) throw new Error("No se abrió la decisión de checks");
    expect(gateBody(store, runId)).toContain("1 test rojo");
    flows.resolveGate(decision.payload.decisionId, "stop", "ui");
    expect(flows.getRun(runId).outcome).toBe("blocked");
    expect(stubs.calls["pr.publish"]).toBeUndefined();
  });

  test("aunque main avance en cada sincronización, valida una vez la base actualizada y publica", async () => {
    const { flows, store, stubs } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "workspace.syncBase": ["rebased", "rebased", "rebased", "rebased"] },
    });
    saveTemplates(flows);
    const { run, nodes } = await runTechlead(flows, store);
    expect(run.outcome).toBe("done");
    expect(nodes.slice(4)).toEqual(["sync", "changes", "checks", "reviews", "commit", "publish", "feedback"]);
    expect(stubs.calls["workspace.syncBase"]).toHaveLength(1);
    expect(stubs.calls["pr.publish"]).toHaveLength(1);
  });

  test("un conflicto pasa por el dev, checks y reviews antes de publicar", async () => {
    const { flows, store, stubs } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "workspace.syncBase": ["conflict"] },
    });
    saveTemplates(flows);

    const { run, nodes } = await runTechlead(flows, store);
    expect(run.outcome).toBe("done");
    expect(nodes.slice(4)).toEqual(["sync", "fix", "checks", "reviews", "commit", "publish", "feedback"]);
    expect(stubs.calls["pr.publish"]).toHaveLength(1);
  });
});

describe("council con el runtime fake", () => {
  test("sin threads abiertos termina en done sin tocar nada", async () => {
    const { flows, store, stubs } = await setup({ script: { "council.threads": ["none"] } });
    flows.save(templates.council!, { scope: "builtin", source: "import" });

    const runId = flows.start("council", { type: "pr", id: "pr_1" }, { pr: { account: "acme", repo: "acme/web", number: 1 }, repo: "rep_1", branch: "cla-1", base: "main" }, { profile: "eco" });
    await finished(store, runId);

    const run = flows.getRun(runId);
    expect(run).toMatchObject({ status: "done", outcome: "done", lane: "maintenance" });
    expect(topLevel(run)).toEqual(["ws", "threads"]);
    expect(stubs.calls["workspace.attach"]).toEqual([{ repo: "rep_1", branch: "cla-1", base: "main" }]);
  });
});

describe("pr-feedback con el runtime fake", () => {
  test("reintenta dos veces sin gastar rondas de fixes y vuelve al CI al recibir la review", async () => {
    const { flows, store, pr, stubs } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "pr.botRound": ["failed", "failed", "lgtm"] },
    });
    saveTemplates(flows);
    const { run } = await runTechlead(flows, store, { externalRounds: 1 });
    expect(run.status).toBe("done");
    expect(pr.node().comments.map((c) => c.body)).toEqual(["/review", "/review", "/review"]);
    expect(stubs.calls["pr.ci"]).toHaveLength(1);
  });

  test("una tercera falla abre la decisión del bot sin pasar por triage", async () => {
    const { flows, store, pr, stubs } = await setup({
      script: { "pr.botRound": ["failed", "failed", "failed"] },
    });
    saveTemplates(flows);
    const id = flows.start("pr-feedback", { type: "issue", id: "CLA-1" }, {
      ws: {}, pr: { account: "acme", repo: "acme/web", number: 1 },
    }, { profile: "eco" });
    await finished(store, id);
    expect(flows.getRun(id).status).toBe("parked");
    expect(notes(store, id)).toEqual([expect.stringContaining("El bot de review volvió a fallar")]);
    expect(pr.node().comments).toHaveLength(3);
    expect(stubs.calls["pr.ci"]).toBeUndefined();
  });

  test("con el LGTM pide el docs review, lo espera con docs: true y no lo vuelve a pedir una vez aprobado", async () => {
    const { flows, store, stubs } = await setup({
      fixtures: fixtures("base", "reviews-ok"),
      script: { "review.requestDocs": ["ok", "none"], "pr.botRound": ["lgtm", "lgtm"] },
    });
    saveTemplates(flows);

    const { runId, run } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "done", outcome: "done" });
    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    expect(flows.getRun(feedback!.id).steps.map((s) => [s.nodeId, s.outcome])).toEqual([
      ["bot-req", "ok"],
      ["bot-wait", "lgtm"],
      ["docs-req", "ok"],
      ["bot-wait", "lgtm"],
      ["docs-req", "none"],
      ["ci-wait", "ok"],
      ["ci-bots", "none"],
    ]);
    expect(stubs.calls["pr.botRound"]!.map((call) => (call as { docs?: unknown }).docs ?? null)).toEqual([null, true]);
  });

  const feedbackSteps = async (script: SetupOptions["script"]) => {
    const { flows, store, stubs, pr } = await setup({ fixtures: fixtures("base", "reviews-ok", "feedback"), script });
    saveTemplates(flows);
    const { runId } = await runTechlead(flows, store);
    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    return { steps: topLevel(flows.getRun(feedback!.id)), stubs, pr, status: flows.getRun(feedback!.id).status, notes: notes(store, feedback!.id) };
  };

  test("tras el seguimiento vuelve a la espera del bot con lo que ya decidió, sin pedir otra review", async () => {
    const { steps, stubs, pr } = await feedbackSteps({ "pr.botRound": [{ outcome: "follow", output: { requestedAt: 7 } }, "lgtm"], "pr.botFollowUp": [{ outcome: "ready", output: { requestedAt: 7, followUp: true } }] });

    expect(steps).toEqual(["bot-req", "bot-wait", "bot-follow", "bot-wait", "docs-req", "ci-wait", "ci-bots"]);
    expect(stubs.calls["pr.botFollowUp"]).toMatchObject([{ after: 7 }]);
    expect(stubs.calls["pr.botRound"]![1]).toMatchObject({ after: 7, followUp: true });
    expect(pr.node().comments).toHaveLength(1);
  });

  test("si el bot no termina de evaluar, pide a lo más tres rondas más y sigue con el CI", async () => {
    const { steps, notes } = await feedbackSteps({ "pr.botRound": ["again", "again", "again", "again"] });
    expect(steps.filter((id) => id === "bot-req")).toHaveLength(4);
    expect(steps.at(-1)).toBe("ci-bots");
    expect(notes).toEqual(["El bot no terminó de evaluar las respuestas"]);
  });

  test("un desacuerdo con el bot abre una decisión con el motivo", async () => {
    const { flows, store } = await setup({ script: { "pr.botRound": [{ outcome: "stuck", output: { items: [], reason: "El bot mantuvo abierto 3 veces lib/a.rb" } }] } });
    saveTemplates(flows);
    const id = flows.start("pr-feedback", { type: "issue", id: "CLA-1" }, { ws: {}, pr: { account: "acme", repo: "acme/web", number: 1 } }, { profile: "eco" });
    await finished(store, id);
    expect(flows.getRun(id).status).toBe("parked");
    expect(notes(store, id)).toEqual([expect.stringContaining("El bot de review sigue sin aprobar")]);
    expect(store.db.all<{ body: string }>("SELECT body FROM decisions" as never).map((d) => d.body).join()).toContain("3 veces lib/a.rb");
  });

  test("un CI rojo ajeno cierra el feedback con una nota", async () => {
    const { flows, store } = await setup({
      fixtures: fixtures("base", "reviews-ok", "feedback"),
      script: { "pr.ci": ["fail"] },
    });
    saveTemplates(flows);

    const { runId, run } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "done", outcome: "done" });
    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    expect(topLevel(flows.getRun(feedback!.id))).toEqual(["bot-req", "bot-wait", "docs-req", "ci-wait", "ci-report", "ci-triage"]);
    expect(notes(store, feedback!.id)).toEqual(["CI rojo ajeno o flaky"]);
  });
});

describe("pr-feedback con los waits reales sobre el GitHub simulado", () => {
  test("el bot da LGTM y el CI está verde: pide la review, espera y termina", async () => {
    const { flows, store, pr } = await setup({ fixtures: fixtures("base", "reviews-ok"), waits: true });
    pr.ci("green");
    saveTemplates(flows);

    const { runId, run } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "done", outcome: "done" });
    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    expect(flows.getRun(feedback!.id).steps.map((s) => [s.nodeId, s.outcome])).toEqual([
      ["bot-req", "ok"],
      ["bot-wait", "lgtm"],
      ["docs-req", "none"],
      ["ci-wait", "ok"],
      ["ci-bots", "none"],
    ]);
  });

  test("un check rojo cierra el feedback con la nota del CI ajeno", async () => {
    const { flows, store, pr } = await setup({ fixtures: fixtures("base", "reviews-ok", "feedback"), waits: true });
    pr.ci("red");
    saveTemplates(flows);

    const { runId, run } = await runTechlead(flows, store);

    expect(run).toMatchObject({ status: "done", outcome: "done" });
    const [feedback] = flows.listRuns().filter((r) => r.parentRunId === runId);
    expect(topLevel(flows.getRun(feedback!.id))).toEqual(["bot-req", "bot-wait", "docs-req", "ci-wait", "ci-report", "ci-triage"]);
    expect(notes(store, feedback!.id)).toEqual(["CI rojo ajeno o flaky"]);
  });
});
