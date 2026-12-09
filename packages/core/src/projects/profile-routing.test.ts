import type { ClankerProject, ProfileRouting } from "@clanker/api";
import { describe, expect, test } from "vitest";
import { chooseProfile, createProfileRouter, planUsage } from "./profile-routing";

const RUNTIMES: Record<string, string[]> = { claude: ["claude-sdk"], codex: ["codex"], mixto: ["claude-sdk", "codex"], zen: ["opencode"] };
const runtimesOf = (slug: string) => RUNTIMES[slug];

describe("chooseProfile", () => {
  test("gana el primero cuyos runtimes están bajo su tope", () => {
    const routing: ProfileRouting = [{ profile: "claude", maxUsage: 80 }, { profile: "codex", maxUsage: 80 }, { profile: "zen", maxUsage: null }];

    expect(chooseProfile(routing, runtimesOf, { "claude-sdk": 79 })?.profile).toBe("claude");
    expect(chooseProfile(routing, runtimesOf, { "claude-sdk": 80, codex: 10 })).toEqual({
      profile: "codex",
      reason: "claude pasa su tope de 80 % (Claude al 80 %). Va codex (Codex al 10 %).",
    });
    expect(chooseProfile(routing, runtimesOf, { "claude-sdk": 95, codex: 99 })?.profile).toBe("zen");
  });

  test("un perfil con varios runtimes pasa su tope si cualquiera lo pasa", () => {
    const routing: ProfileRouting = [{ profile: "mixto", maxUsage: 50 }, { profile: "zen", maxUsage: null }];

    expect(chooseProfile(routing, runtimesOf, { "claude-sdk": 10, codex: 60 })?.profile).toBe("zen");
  });

  test("si todos pasan su tope va el último, y un perfil que ya no existe se salta", () => {
    const routing: ProfileRouting = [{ profile: "claude", maxUsage: 50 }, { profile: "codex", maxUsage: 50 }, { profile: "borrado", maxUsage: null }];

    expect(chooseProfile(routing, runtimesOf, { "claude-sdk": 90, codex: 70 })).toEqual({
      profile: "codex",
      reason: "claude pasa su tope de 50 % (Claude al 90 %); codex pasa su tope de 50 % (Codex al 70 %). Todos pasan su tope: va el último, codex.",
    });
    expect(chooseProfile([{ profile: "borrado", maxUsage: null }], runtimesOf, {})).toBeUndefined();
  });

  test("un runtime sin uso medido cuenta 0 %", () => {
    expect(chooseProfile([{ profile: "zen", maxUsage: 1 }, { profile: "claude", maxUsage: null }], runtimesOf, {})?.profile).toBe("zen");
  });
});

describe("planUsage", () => {
  const now = 1_000_000;

  test("toma la ventana más llena de cada plan y cuenta 0 la que ya se reinició", () => {
    expect(
      planUsage(
        {
          claude: { fiveHour: { utilization: 0.42, resetsAt: now + 1 }, sevenDay: { utilization: 0.9, resetsAt: now - 1 } },
          codex: { state: "ready", usage: { windows: [{ id: "primary", windowMins: 300, usedPercent: 12.4 }, { id: "secondary", windowMins: 10080, usedPercent: 61.6 }] } },
        },
        now,
      ),
    ).toEqual({ "claude-sdk": 42, codex: 62 });
  });

  test("sin nada medido no inventa un uso", () => {
    expect(planUsage({ claude: undefined, codex: undefined }, now)).toEqual({});
    expect(planUsage({ claude: {}, codex: { state: "ready" } }, now)).toEqual({});
  });
});

describe("createProfileRouter", () => {
  const profileBodies: Record<string, object> = {
    claude: { roles: { dev: { model: "sonnet" } } },
    codex: { roles: { dev: { runtime: "codex", model: "gpt-5.5" }, reviewer: { runtime: "codex", model: "gpt-5.5" } } },
    fijo: { roles: { dev: { model: "haiku" } } },
  };
  const project = (extra: Partial<ClankerProject>): Pick<ClankerProject, "profileRouting" | "defaultProfileId"> => ({ profileRouting: null, defaultProfileId: "fijo", ...extra });

  function router({ usage = {}, blocked = [], defaults = null }: { usage?: Record<string, number>; blocked?: string[]; defaults?: ProfileRouting | null } = {}) {
    return createProfileRouter({
      defs: { resolve: ((_kind: string, slug: string) => (profileBodies[slug] ? { id: `def_${slug}`, body: profileBodies[slug] } : undefined)) as never },
      projects: { defaults: () => ({ defaultFlowId: null, defaultProfileId: "fijo", profileRouting: defaults, parallel: 1, maxCostUsd: null }) },
      runtimeOf: (requested) => requested ?? "claude-sdk",
      usage: () => usage,
      runtimeBlocked: (runtime) => blocked.includes(runtime),
    });
  }
  const chain: ProfileRouting = [{ profile: "claude", maxUsage: 80 }, { profile: "codex", maxUsage: null }];

  test("sin balanceo en ninguna parte corre con el perfil fijo del proyecto", () => {
    expect(router().choose(project({}))).toEqual({ profile: "fijo", source: "fixed", reason: "Sin balanceo: el perfil fijo, fijo.", usage: {} });
  });

  test("el balanceo del proyecto pisa al de Ajustes, y el de Ajustes rige sobre un proyecto sin balanceo propio", () => {
    const r = router({ usage: { "claude-sdk": 85 }, defaults: [{ profile: "fijo", maxUsage: null }] });

    expect(r.choose(project({ profileRouting: chain }))).toMatchObject({ profile: "codex", source: "project" });
    expect(r.choose(project({}))).toMatchObject({ profile: "fijo", source: "defaults" });
    expect(router({ defaults: chain }).choose()).toMatchObject({ profile: "claude", source: "defaults" });
  });

  test("un runtime con el breaker abierto cuenta 100 %", () => {
    const choice = router({ usage: { "claude-sdk": 5 }, blocked: ["claude-sdk"] }).choose(project({ profileRouting: chain }));

    expect(choice).toMatchObject({ profile: "codex", usage: { "claude-sdk": 100 } });
  });

  test("los runtimes de un perfil salen de sus entradas, con el de por defecto para las que no lo dicen", () => {
    expect(router({ usage: { codex: 90 } }).choose(project({ profileRouting: [{ profile: "codex", maxUsage: 50 }, { profile: "claude", maxUsage: null }] })).profile).toBe("claude");
  });

  test("si ningún perfil del balanceo existe cae al fijo, y sin proyecto no hay perfil que elegir", () => {
    const r = router();

    expect(r.choose(project({ profileRouting: [{ profile: "borrado", maxUsage: null }] }))).toMatchObject({ profile: "fijo", source: "fixed" });
    expect(r.profileFor(undefined)).toBeUndefined();
    expect(r.profileFor(project({ profileRouting: chain }))).toBe("claude");
  });
});
