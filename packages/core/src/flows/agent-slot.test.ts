import { FlowDef, type Role } from "@clanker/api";
import { afterEach, expect, test, vi } from "vitest";
import type { AgentSlot } from "../recipe/recipe";
import { devRole, harness as createHarness, okReport, WAIT, type AgentScript } from "../testing/flows-harness";
import { EnvironmentError } from "./catalog";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const base = devRole("Eres dev.");
const dev: Role = { ...base, modes: { ...base.modes, implement: { ...base.modes.implement!, testEnv: true } } };
const agent = (mode: string, next: string) => ({ type: "agent", role: "dev", mode, brief: {}, retry: { max: 0, backoffSec: [] }, on: { ok: next, changes: next } });
const flow = FlowDef.parse({
  schema: 1,
  id: "slots",
  name: "slots",
  trigger: { type: "manual" },
  start: "plan",
  nodes: { plan: agent("plan", "implement"), implement: agent("implement", "@done") },
});

function setup(agentSlotFor: () => Promise<AgentSlot | undefined>, script?: AgentScript) {
  const h = createHarness({ roles: { dev }, agentSlotFor, script });
  cleanups.push(h.cleanup);
  h.flows.save(flow, { scope: "user", source: "test" });
  return { ...h, launch: () => h.flows.start("slots", { type: "issue", id: "CLA-1" }, {}, { profile: "default" }) };
}

test("solo el modo con testEnv toma un slot: lo recibe en el brief y se suelta al terminar el paso", async () => {
  const release = vi.fn();
  const acquire = vi.fn(() => Promise.resolve({ testEnv: { env: { DB: "db_1" } }, release }));
  const releasedDuringRun: number[] = [];
  const h = setup(acquire, () => {
    releasedDuringRun.push(release.mock.calls.length);
    return Promise.resolve(okReport());
  });

  const runId = h.launch();
  await vi.waitFor(() => expect(h.flows.getRun(runId).status).toBe("done"), WAIT);

  expect(acquire).toHaveBeenCalledTimes(1);
  expect(h.calls.map((c) => c.prompt.includes('"DB": "db_1"'))).toEqual([false, true]);
  expect(releasedDuringRun).toEqual([0, 0]);
  expect(release).toHaveBeenCalledTimes(1);
});

test("perder el slot interrumpe al agente y el paso no termina bien", async () => {
  const lost = new AbortController();
  const release = vi.fn();
  const h = setup(
    () => Promise.resolve({ testEnv: { env: { DB: "db_1" } }, lost: lost.signal, release }),
    (call) => {
      if (!call.prompt.includes("db_1")) return Promise.resolve(okReport());
      lost.abort();
      return new Promise(() => {});
    },
  );

  const runId = h.launch();
  await vi.waitFor(() => expect(h.flows.getRun(runId).status).toBe("parked"), WAIT);

  expect(h.flows.getRun(runId).steps.at(-1)).toMatchObject({ nodeId: "implement", outcome: "error", error: "interrumpido" });
  expect(release).toHaveBeenCalledTimes(1);
});

test("si el entorno del repo está caído el agente no se lanza y el paso queda pendiente", async () => {
  const acquire = vi.fn(() => Promise.reject(new EnvironmentError("repo:repo_a", "No responde: Postgres.")));
  const h = setup(acquire);

  const runId = h.launch();
  await vi.waitFor(() => expect(acquire).toHaveBeenCalled(), WAIT);

  await vi.waitFor(() => expect(h.flows.getRun(runId).steps.at(-1)).toMatchObject({ nodeId: "implement", status: "pending", error: "No responde: Postgres." }), WAIT);
  expect(h.calls).toHaveLength(1);
});
