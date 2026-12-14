import { FlowDef, type Event, type EventType} from "@clanker/api";
import type { Defs } from "../defs/defs";
import type { Engine } from "../flows/engine";
import type { ProfileRouter } from "../projects/profile-routing";
import type { Projects } from "../projects/projects";
import type { Store } from "../store/store";
import type { Repos } from "../repos/repos";
import type { ErrorReporter } from "../errors/reporter";
import { hasLiveChildren, prById, prRefOf } from "../github/pr-rows";

/** Los eventos de un PR que arrancan flujos (`trigger.type` del flujo es el mismo texto). */
const TRIGGERS = ["pr.comment", "pr.conflict", "pr.baseConflict", "pr.merged", "pr.base_rewritten"] as const satisfies readonly EventType[];

export interface TriggersDeps {
  store: Store;
  defs: Pick<Defs, "list" | "resolve">;
  projects: Pick<Projects, "get">;
  /** El perfil de la corrida: el balanceo del proyecto que abrió el PR. */
  profiles: Pick<ProfileRouter, "profileFor">;
  repos: Pick<Repos, "get" | "config">;
  flows: Pick<Engine, "start">;
  errors: ErrorReporter;
}

/**
 * Arranca los flujos cuyo `trigger` es el evento de un PR del sistema (`docs/design.html#d-ops`, "Watch:
 * eventos y qué disparan"): sobre ese PR como sujeto, con el carril del flujo (los `pr.*` van a
 * mantenimiento) y el perfil del proyecto que abrió el PR. Escucha el store y no a Watch, así que sirve
 * igual a un evento que emite otra pieza (`stack.restack` anota `pr.conflict`). Solo los PRs `owned`
 * disparan flujos; los demás (los tuyos que el sistema no abrió) solo generan el evento.
 *
 * Params: un flujo recibe lo que declare entre `pr` (`PrRef`), `repo` (el id del repo registrado), `branch`
 * (la branch del PR), `prId` (su fila; un PR `local` no tiene `pr`), los campos del payload del evento (`sha`, `from`, `to`, `base`, `threadIds`, `files`...) y los
 * `flowParams` del proyecto que abrió el PR (una política como `rebaseNonDraft`). El `filter` del trigger
 * pide que cada clave valga lo mismo en el payload, que además lleva `local` (si el PR vive solo en la máquina). `start` es idempotente por (flujo, sujeto): un
 * evento nuevo con la corrida anterior todavía viva no abre otra. Un flujo que no arranca (falta un
 * param, un rol) deja un evento `error` y no frena a los demás. Devuelve cómo dejar de escuchar.
 */
export function startTriggers({ store, defs, projects, profiles, repos, flows, errors }: TriggersDeps): () => void {
  function dispatch(event: Event): void {
    if (event.subject?.type !== "pr") return;
    const row = prById(store.db, event.subject.id);
    if (!row?.owned) return;
    // Un PR local (stacks locales) no está en GitHub: sus flujos reciben `prId` en vez de `pr`.
    const local = row.state === "local";
    const filters = { ...event.payload, local, ...(event.type === "pr.merged" && { hasLiveChildren: hasLiveChildren(store.db, row.id) }) };
    const pr = local ? undefined : prRefOf(repos, row);
    if (!pr && !local) return;
    // Con threads de council un rebase reescribiría su historia, y eso nunca se fuerza (`workspaces.rebase`).
    if (event.type === "pr.conflict" && row.detail?.threads.councilEver) return;

    const project = event.projectId ? projects.get(event.projectId) : undefined;
    // Lo que el evento da pisa a los `flowParams` del proyecto, que solo cambian defaults.
    const available: Record<string, unknown> = { ...project?.flowParams, ...event.payload, ...(pr && { pr }), prId: row.id, repo: row.repoId, branch: row.headRef };
    const profile = profiles.profileFor(project);

    for (const slug of new Set(defs.list("flow").map((def) => def.slug))) {
      // El flujo que gana para este repo; uno que ya no valida lo reporta quien lo lance.
      const def = defs.resolve("flow", slug, { repoId: row.repoId });
      const parsed = def && FlowDef.safeParse(def.body);
      if (!parsed?.success || parsed.data.trigger.type !== event.type || !matches(parsed.data.trigger.filter, filters)) continue;
      const declared = Object.keys(parsed.data.params ?? {});
      const params = Object.fromEntries(declared.flatMap((name) => (name in available ? [[name, available[name]]] : [])));
      const scope = `trigger ${slug}`;
      try {
        flows.start(slug, event.subject, params, { projectId: event.projectId, repoId: row.repoId, profile });
        errors.clear(scope);
      } catch (error) {
        errors.report(scope, error);
      }
    }
  }

  return store.events.subscribe(
    (event) => {
      try {
        dispatch(event);
      } catch (error) {
        errors.report(`trigger ${event.type}`, error);
      }
    },
    { types: [...TRIGGERS] },
  );
}

function matches(filter: Record<string, unknown> | undefined, payload: Record<string, unknown>): boolean {
  return Object.entries(filter ?? {}).every(([key, value]) => JSON.stringify(payload[key]) === JSON.stringify(value));
}
