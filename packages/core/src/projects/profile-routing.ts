import { type AgentRuntimeId, type ClankerProject, type ClaudeStatus, type CodexStatus, Profile, type ProfileChoice, type ProfileRouting } from "@clanker/api";
import type { Defs } from "../defs/defs";
import type { Projects } from "./projects";

/** Cómo se nombra un runtime en el motivo que lee la persona. */
const RUNTIME_LABEL: Record<string, string> = { "claude-sdk": "Claude", codex: "Codex", opencode: "opencode" };
const labelOf = (runtime: string) => RUNTIME_LABEL[runtime] ?? runtime;

/**
 * El balanceo puro (`docs/design.html#d-ops`, desvío: el diseño no lo trae). Gana el primer perfil de `routing` cuyos
 * runtimes están todos bajo su `maxUsage`; si ninguno lo está, el último que exista. Un perfil que ya no existe
 * (`runtimesOf` da `undefined`) se salta. Un runtime que no está en `usage` cuenta 0 %. `undefined` si ninguno existe.
 */
export function chooseProfile(
  routing: ProfileRouting,
  runtimesOf: (profile: string) => readonly string[] | undefined,
  usage: Readonly<Record<string, number>>,
): { profile: string; reason: string } | undefined {
  const skipped: string[] = [];
  let last: { profile: string; runtimes: readonly string[] } | undefined;
  for (const { profile, maxUsage } of routing) {
    const runtimes = runtimesOf(profile);
    if (runtimes === undefined) continue;
    last = { profile, runtimes };
    const over = maxUsage === null ? [] : runtimes.filter((runtime) => (usage[runtime] ?? 0) >= maxUsage);
    if (over.length === 0) {
      const seen = describe(runtimes, usage);
      const head = skipped.length === 0 ? "" : `${skipped.join("; ")}. `;
      return { profile, reason: `${head}Va ${profile}${seen === "" ? "" : ` (${seen})`}.` };
    }
    skipped.push(`${profile} pasa su tope de ${maxUsage} % (${describe(over, usage)})`);
  }
  if (last === undefined) return undefined;
  return { profile: last.profile, reason: `${skipped.join("; ")}. Todos pasan su tope: va el último, ${last.profile}.` };
}

function describe(runtimes: readonly string[], usage: Readonly<Record<string, number>>): string {
  return runtimes
    .filter((runtime) => usage[runtime] !== undefined)
    .map((runtime) => `${labelOf(runtime)} al ${usage[runtime]} %`)
    .join(", ");
}

/**
 * El % de la ventana más llena de cada plan que el core conoce, por runtime. Una ventana cuyo `resetsAt` ya pasó
 * cuenta 0: se reinició aunque nadie haya vuelto a medir.
 */
export function planUsage(
  { claude, codex }: { claude: ClaudeStatus["usage"]; codex: CodexStatus | undefined },
  now: number,
): Record<string, number> {
  const live = (resetsAt: number | undefined) => resetsAt === undefined || resetsAt > now;
  const usage: Record<string, number> = {};
  const claudeWindows = [claude?.fiveHour, claude?.sevenDay].filter((w) => w !== undefined);
  if (claudeWindows.length > 0) {
    usage["claude-sdk"] = Math.round(Math.max(...claudeWindows.map((w) => (live(w.resetsAt) ? w.utilization * 100 : 0))));
  }
  const codexWindows = codex?.usage?.windows ?? [];
  if (codexWindows.length > 0) {
    usage.codex = Math.round(Math.max(...codexWindows.map((w) => (live(w.resetsAt) ? w.usedPercent : 0))));
  }
  return usage;
}

export interface ProfileRouter {
  /** El perfil con que empieza ahora una corrida del proyecto (sin proyecto, el balanceo de Ajustes) y por qué. */
  choose(project?: Pick<ClankerProject, "profileRouting" | "defaultProfileId">): ProfileChoice;
  /** El slug de `choose`, para `flows.start`; sin proyecto, `undefined` (una corrida sin proyecto no tiene perfil propio). */
  profileFor(project: Pick<ClankerProject, "profileRouting" | "defaultProfileId"> | undefined): string | undefined;
}

export interface ProfileRouterDeps {
  defs: Pick<Defs, "resolve">;
  projects: Pick<Projects, "defaults">;
  /** El runtime con que corre una entrada de perfil (`RuntimeRegistry.idFor`: respeta `CORE_RUNTIME`). */
  runtimeOf: (requested: AgentRuntimeId | undefined) => string;
  /** El % usado de cada plan por runtime (`planUsage`). */
  usage: () => Record<string, number>;
  /** Si el breaker `runtime:<id>` está abierto (cuota agotada, login vencido): ese runtime cuenta 100 %. */
  runtimeBlocked: (runtime: string) => boolean;
}

/**
 * Elige el perfil de cada corrida nueva: el balanceo del proyecto, si no el de Ajustes, y sin ninguno el perfil fijo
 * del proyecto. Lo usan todos los que lanzan una corrida con el perfil de un proyecto (cola, triggers, rebase a pedido,
 * republicar) y el Scheduler al mirar los breakers.
 */
export function createProfileRouter({ defs, projects, runtimeOf, usage, runtimeBlocked }: ProfileRouterDeps): ProfileRouter {
  const runtimesOf = (slug: string): string[] | undefined => {
    const def = defs.resolve("profile", slug);
    if (!def) return undefined;
    const body = Profile.safeParse(def.body);
    if (!body.success) return [runtimeOf(undefined)];
    return [...new Set(Object.values(body.data.roles).map((entry) => runtimeOf(entry.runtime)))];
  };

  function choose(project?: Pick<ClankerProject, "profileRouting" | "defaultProfileId">): ProfileChoice {
    const own = project?.profileRouting ?? null;
    const routing = own ?? projects.defaults().profileRouting;
    const fixed = project ? project.defaultProfileId : projects.defaults().defaultProfileId;
    const measured = usage();
    if (routing === null) {
      return { profile: fixed, source: "fixed", reason: fixed === null ? "Sin balanceo ni perfil fijo." : `Sin balanceo: el perfil fijo, ${fixed}.`, usage: measured };
    }
    const effective = { ...measured };
    for (const runtime of new Set(routing.flatMap(({ profile }) => runtimesOf(profile) ?? []))) {
      if (runtimeBlocked(runtime)) effective[runtime] = 100;
    }
    const source = own === null ? "defaults" : "project";
    const picked = chooseProfile(routing, runtimesOf, effective);
    if (!picked) {
      return { profile: fixed, source: "fixed", reason: `Ningún perfil del balanceo existe: el perfil fijo${fixed === null ? "" : `, ${fixed}`}.`, usage: effective };
    }
    return { profile: picked.profile, source, reason: picked.reason, usage: effective };
  }

  return {
    choose,
    profileFor: (project) => (project ? (choose(project).profile ?? undefined) : undefined),
  };
}
