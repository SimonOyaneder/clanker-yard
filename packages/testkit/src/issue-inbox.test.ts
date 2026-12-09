import { isLiveRun } from "@clanker/api";
import { afterEach, expect, test, vi } from "vitest";
import { startTechleadScenario, type TechleadScenario } from "./techlead-scenario";

// El inbox de issues de punta a punta: una issue de Linear que no es de ningún proyecto de Yard se manda por la API (la
// misma que usa el MCP), el core crea el inbox del workspace y el Scheduler la lanza sola en el repo pedido, hasta el PR.

vi.setConfig({ testTimeout: 60_000 });

let scenario: TechleadScenario | undefined;
afterEach(async () => {
  await scenario?.cleanup();
  scenario = undefined;
});

test("una issue mandada al inbox corre sola con el flujo y el perfil por defecto, reclamada en Linear", async () => {
  scenario = await startTechleadScenario({ tracker: "linear", scheduler: true });
  const { client, linear, team } = scenario;
  const repoId = scenario.project.repos[0]!.repoId;
  await client.projects.setDefaults({ defaultFlowId: "de-issue-a-pr", defaultProfileId: "eco" });
  // De otro proyecto de Linear: el proyecto Web de Yard no la ve, solo el inbox.
  const created = linear!.workspace.addIssue({
    team: team!,
    title: "Validar el monto de una transfer",
    description: "Una transfer con un monto negativo no debería crearse.\n\nCriterios de aceptación\n- El monto se redondea\n- Un monto menor o igual a 0 se rechaza\n",
    project: linear!.workspace.addProject("Otro"),
  });

  const sent = await client.issues.toInbox({ issue: `https://linear.app/clanker-yard/issue/${created.identifier}/validar`, repo: repoId });

  const inbox = sent.project;
  expect(inbox).toMatchObject({ kind: "inbox", defaultFlowId: "de-issue-a-pr", defaultProfileId: "eco", repos: [{ repoId }] });
  const run = await vi.waitFor(
    async () => {
      const [found] = await client.runs.list({ projectId: inbox.id });
      if (!found || isLiveRun(found.status)) throw new Error("la corrida del inbox aún no termina");
      return found;
    },
    { timeout: 50_000, interval: 200 },
  );
  expect(run).toMatchObject({ subject: { type: "issue", id: sent.issue.id }, status: "done" });
  // El único PR del GitHub simulado es el del repo pedido.
  expect(scenario.pr().node()).toMatchObject({ headRefName: "web-1-validar-el-monto-de-una-transfer" });
  expect(created.assignee?.id).toBe(linear!.workspace.viewer.id);
  expect(await client.runs.list({ projectId: scenario.project.id })).toEqual([]);
});
