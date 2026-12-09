import { isLiveRun, type InboxedIssue, type IssueDetail, type Origin, type ToInbox } from "@clanker/api";
import { and, eq } from "drizzle-orm";
import type { Connections } from "../connections/connections";
import { BadRequestError } from "../errors/domain";
import { messageOf } from "../errors/format";
import type { Repos } from "../repos/repos";
import { inboxItems, issues as issueRows, runs } from "../store/schema";
import type { Store } from "../store/store";
import type { Issues } from "../tracker/issues";
import type { Tracker } from "../tracker/tracker";
import type { Trackers } from "../tracker/trackers";
import type { Projects } from "./projects";

/** La issue no se puede mandar al inbox: el mensaje dice por qué y qué hacer. Nada se guardó. */
export class InboxError extends BadRequestError {}

export interface IssueInboxDeps {
  store: Store;
  projects: Projects;
  issues: Issues;
  repos: Pick<Repos, "get" | "list">;
  connections: Pick<Connections, "list">;
  trackers: Trackers;
}

export interface IssueInbox {
  /**
   * Lee la issue de Linear (por su URL, o por su key en cada workspace conectado), la deja en el caché como issue del
   * inbox de su workspace (`Projects.inbox`) y emite `issue.queued` para que el Scheduler la lance. Con `repo`, ese
   * repo entra a los del inbox y la issue corre ahí; sin él, un inbox sin repos toma todos los registrados (con uno
   * solo corre ahí, con varios la bandeja pregunta cuál, como en cualquier proyecto). Lanza `InboxError`.
   */
  add(input: ToInbox, origin: Origin): Promise<InboxedIssue>;
}

const ISSUE_URL = /^https?:\/\/linear\.app\/([^/]+)\/issue\/([a-z][a-z0-9]*-\d+)/i;
const ISSUE_KEY = /^[a-z][a-z0-9]*-\d+$/i;

export function createIssueInbox({ store, projects, issues, repos, connections, trackers }: IssueInboxDeps): IssueInbox {
  /** La key de la issue y, si vino una URL, el workspace de Linear. */
  function parse(text: string): { account?: string; key: string } {
    const url = ISSUE_URL.exec(text);
    if (url) return { account: url[1]!, key: url[2]!.toUpperCase() };
    if (ISSUE_KEY.test(text)) return { key: text.toUpperCase() };
    throw new InboxError(`"${text}" no es una issue de Linear: pega su key (ENG-123) o su URL.`);
  }

  /** La issue y el workspace donde está: el de la URL o el primero de los conectados que la tenga. */
  async function find(text: string): Promise<{ account: string; tracker: Tracker; issue: IssueDetail }> {
    const { account: wanted, key } = parse(text);
    const accounts = connections.list().filter((c) => c.provider === "linear").map((c) => c.account);
    if (accounts.length === 0) throw new InboxError("Linear no está conectado: conéctalo en Conexiones para mandar issues al inbox.");
    if (wanted !== undefined && !accounts.includes(wanted)) {
      throw new InboxError(`El workspace ${wanted} de Linear no está conectado (hay ${accounts.join(", ")}): conéctalo en Conexiones.`);
    }
    const failures: string[] = [];
    for (const account of wanted === undefined ? accounts : [wanted]) {
      const tracker = trackers({ slug: `inbox-${account}`, tracker: "linear", trackerAccount: account });
      if (!tracker) throw new InboxError("Este core no tiene el adapter de Linear.");
      try {
        return { account, tracker, issue: await tracker.getIssue({ tracker: "linear", id: key, key, url: "" }) };
      } catch (error) {
        failures.push(`${account}: ${messageOf(error)}`);
      }
    }
    throw new InboxError(`No pude leer ${key} de Linear (${failures.join("; ")}).`);
  }

  return {
    async add(input, origin) {
      if (input.repo !== undefined && !repos.get(input.repo)) {
        throw new InboxError(`No existe el repo ${input.repo}: regístralo con repos.add.`);
      }
      const { account, tracker, issue } = await find(input.issue);
      const key = issue.ref.key;
      if (issue.status === "done" || issue.status === "canceled") {
        throw new InboxError(`${key} está cerrada en Linear (${issue.rawStatus}): reábrela para mandarla al inbox.`);
      }
      // Lanzarla la reclama, y reclamar falla con la issue de otra persona: mejor decirlo ahora que dejarla trabada en la cola.
      const me = await tracker.viewer();
      if (issue.assignee !== undefined && issue.assignee.id !== me.id) {
        throw new InboxError(`${key} está asignada a ${issue.assignee.name}: asígnatela o déjala sin dueño para mandarla al inbox.`);
      }

      const inboxOf = projects.list().find((p) => p.kind === "inbox" && p.trackerAccount === account);
      const excluded = issue.labels.find((label) => (inboxOf?.queueFilter.excludeLabels ?? ["no-clanker"]).includes(label));
      if (excluded !== undefined) {
        throw new InboxError(`${key} tiene el label ${excluded}, que la saca de la cola: quítaselo en Linear para mandarla al inbox.`);
      }

      const cached = store.db
        .select({ id: issueRows.id, projectId: issueRows.projectId })
        .from(issueRows)
        .where(and(eq(issueRows.tracker, issue.ref.tracker), eq(issueRows.trackerId, issue.ref.id)))
        .get();
      const inbox = projects.inbox(account, origin);
      const movedFrom = cached !== undefined && cached.projectId !== inbox.id ? cached.projectId : null;
      if (cached !== undefined && movedFrom !== null) {
        const live = store.db
          .select({ status: runs.status })
          .from(runs)
          .where(and(eq(runs.subjectType, "issue"), eq(runs.subjectId, cached.id)))
          .all()
          .some((run) => isLiveRun(run.status));
        if (live) {
          const from = projects.get(movedFrom)?.name ?? movedFrom;
          throw new InboxError(`${key} tiene una corrida viva en ${from}: espera a que termine o cancélala antes de mandarla al inbox.`);
        }
      }
      if (input.repo !== undefined && !inbox.repos.some((bound) => bound.repoId === input.repo)) {
        projects.update(inbox.id, { repos: [...inbox.repos, { repoId: input.repo, labels: [] }] }, origin);
      } else if (input.repo === undefined && inbox.repos.length === 0) {
        // Sin repo pedido y un inbox sin repos: los registrados. Con uno corre ahí; con varios, la bandeja pregunta cuál.
        projects.update(inbox.id, { repos: repos.list().map((repo) => ({ repoId: repo.id, labels: [] })) }, origin);
      }

      const adopted = issues.adopt(issue, inbox.id, origin);
      store.tx((tx) => {
        const item = tx.db.insert(inboxItems).values({ issueId: adopted.id, repoId: input.repo ?? null, createdAt: Date.now() });
        if (input.repo === undefined) item.onConflictDoNothing().run();
        else item.onConflictDoUpdate({ target: inboxItems.issueId, set: { repoId: input.repo } }).run();
        tx.emit({ type: "issue.queued", origin, projectId: inbox.id, subject: { type: "issue", id: adopted.id }, payload: { issueId: adopted.id } });
      });
      return { project: projects.get(inbox.id)!, issue: adopted, movedFrom };
    },
  };
}
