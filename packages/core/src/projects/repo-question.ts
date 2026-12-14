import type { ClankerProject, IssueId, RepoId } from "@clanker/api";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { openDecision } from "../decisions/decisions";
import { decisions, inboxItems, issues, runs } from "../store/schema";
import type { Store } from "../store/store";
import type { Repos } from "../repos/repos";
import { planIssue, repoOfRun, type IssuePlan } from "./issue-repos";

type ProjectRepos = Pick<ClankerProject, "id" | "repos">;

/** El título de la decisión que pregunta de qué repo es una issue ambigua; su sujeto es la issue. */
const QUESTION = "¿De qué repo es ";

/**
 * Los repos que el usuario eligió para sus issues ambiguas: la última respuesta de cada issue a la decisión
 * de `askWhichRepo`. La opción es la de `repoOption` (o el id del repo). Si la última respuesta ya no es de un repo
 * del proyecto, la issue sigue ambigua en vez de usar una respuesta anterior. En un inbox, el `repo` con que se mandó
 * la issue (`inbox_items`) gana a la respuesta.
 */
export function chosenRepos(store: Store, repos: Repos, project: ProjectRepos): Map<IssueId, RepoId> {
  const rows = store.db
    .select()
    .from(decisions)
    .where(and(eq(decisions.projectId, project.id), eq(decisions.kind, "question"), eq(decisions.status, "answered")))
    .orderBy(desc(decisions.id))
    .all();
  const chosen = new Map<IssueId, RepoId>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.subject?.type !== "issue" || !row.title.startsWith(QUESTION) || seen.has(row.subject.id)) continue;
    seen.add(row.subject.id);
    const option = row.resolution?.option;
    const bound = project.repos.find(({ repoId }) => repoId === option || repoOption(repos, project, repoId) === option);
    if (bound) chosen.set(row.subject.id as IssueId, bound.repoId);
  }
  // El repo que pidió quien mandó la issue al inbox gana a la pregunta: solo se pregunta cuando no pidió ninguno.
  const sent = store.db
    .select({ issueId: inboxItems.issueId, repoId: inboxItems.repoId })
    .from(inboxItems)
    .innerJoin(issues, eq(issues.id, inboxItems.issueId))
    .where(and(eq(issues.projectId, project.id), isNotNull(inboxItems.repoId)))
    .all();
  for (const { issueId, repoId } of sent) {
    if (repoId !== null && project.repos.some((bound) => bound.repoId === repoId)) chosen.set(issueId, repoId);
  }
  return chosen;
}

/**
 * Deja en la bandeja la pregunta de qué repo del proyecto es la issue (una `question` con los nombres de
 * los repos como opciones) si no hay una pendiente. Responderla la saca de `ambiguous` en el próximo tick.
 */
export function askWhichRepo(store: Store, repos: Repos, project: ProjectRepos & { slug: string }, issue: { id: IssueId; title: string; ref: { key: string } }): void {
  const subject = { type: "issue", id: issue.id } as const;
  store.tx((tx) => {
    const pending = tx.db
      .select({ id: decisions.id, subject: decisions.subject, title: decisions.title })
      .from(decisions)
      .where(and(eq(decisions.projectId, project.id), eq(decisions.kind, "question"), eq(decisions.status, "pending")))
      .all()
      .some((row) => row.subject?.id === issue.id && row.title.startsWith(QUESTION));
    if (pending) return;
    openDecision(tx, {
      kind: "question",
      projectId: project.id,
      subject,
      title: `${QUESTION}${issue.ref.key}?`,
      body: `${issue.title}\n\nLas etiquetas de ${issue.ref.key} no identifican un repo de ${project.slug}. Elige uno para que la issue pueda arrancar. Si toca varios, configura las etiquetas de cada repo en el proyecto y agrégalas a la issue.`,
      options: project.repos.map(({ repoId }) => repoOption(repos, project, repoId)),
    });
  });
}

/**
 * La opción de un repo en la pregunta: su nombre, o el nombre con el id si otro repo del proyecto se llama igual
 * (dos checkouts del mismo repo): con el nombre solo, elegir uno correría la issue en el otro.
 */
function repoOption(repos: Repos, project: ProjectRepos, repoId: RepoId): string {
  const name = repos.get(repoId)?.name;
  if (name === undefined) return repoId;
  const twins = project.repos.filter((bound) => repos.get(bound.repoId)?.name === name).length;
  return twins > 1 ? `${name} (${repoId})` : name;
}

/** El plan de una issue con sus corridas dev y su elección, leídos del store. */
export function issuePlan(store: Store, repos: Repos, project: ProjectRepos, issue: { id: IssueId; labels: readonly string[] }): IssuePlan {
  const rows = store.db
    .select({ params: runs.params })
    .from(runs)
    .where(and(eq(runs.subjectType, "issue"), eq(runs.subjectId, issue.id), eq(runs.lane, "dev"), isNull(runs.parentRunId)))
    .all();
  const chosen = chosenRepos(store, repos, project).get(issue.id);
  return planIssue(project, issue.labels, chosen, rows.map((row) => ({ repoId: repoOfRun(row.params) })));
}
