import { NewProject, type RepoId } from "@clanker/api";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { createConnections, type Connections } from "../connections/connections";
import { createDefs, type Defs } from "../defs/defs";
import { createLinearTracker } from "../linear/tracker";
import { createRepos, type Repos } from "../repos/repos";
import { createProjectQueue } from "../scheduler/project-queue";
import { createFileSecrets } from "../secrets/encrypted-file";
import { newId } from "../store/conventions";
import { runs } from "../store/schema";
import { openStore, type Store } from "../store/store";
import { startFakeLinear, type FakeLinear } from "../testing/linear/fake-linear";
import type { FakeProject, FakeTeam } from "../testing/linear/fake-workspace";
import { createIssues, type Issues } from "../tracker/issues";
import { createLocalTracker } from "../tracker/local";
import type { Tracker } from "../tracker/tracker";
import { storedBinding } from "../tracker/tracker-projects";
import { createTrackers, type Trackers } from "../tracker/trackers";
import { createIssueInbox, InboxError, type IssueInbox } from "./inbox";
import { createProjects, type Projects } from "./projects";
import { issuePlan } from "./repo-question";

const CLIENT_ID = "test-client-id";
const states = JSON.parse(readFileSync(new URL("../linear/fixtures/states.clanker-yard.json", import.meta.url), "utf8")) as { name: string; type: string }[];

let dir: string;
let store: Store;
let connections: Connections;
const fakes = new Map<string, FakeLinear>();
let projects: Projects;
let issues: Issues;
let repos: Repos;
let trackers: Trackers;
let inbox: IssueInbox;
let defs: Defs;

/** Conecta el workspace `urlKey` (un Linear falso propio) en el mismo core. */
async function connect(urlKey: string) {
  const linear = await startFakeLinear({ clientId: CLIENT_ID, workspace: urlKey });
  fakes.set(urlKey, linear);
  const own = createConnections({ store, secrets: createFileSecrets({ dir: join(dir, "secrets") }), linear: { clientId: CLIENT_ID, redirectPort: 0, endpoints: linear.endpoints } });
  const { url, done } = await own.linearAuth("ui");
  const authorize = await fetch(url, { redirect: "manual" });
  await fetch(authorize.headers.get("location")!);
  await done;
  connections = own;
}

const teams = new Map<string, { team: FakeTeam; project: FakeProject }>();

/** Una issue nueva en el workspace `urlKey` (equipo ACM en acme y CLA en clanker-yard), en su proyecto "Cola". */
function addIssue(urlKey: string, title: string, extra: { state?: string; assignee?: "otra"; labels?: string[] } = {}) {
  const w = fakes.get(urlKey)!.workspace;
  if (!teams.has(urlKey)) teams.set(urlKey, { team: w.addTeam(urlKey === "acme" ? "ACM" : "CLA", states), project: w.addProject("Cola") });
  const { team, project } = teams.get(urlKey)!;
  return w.addIssue({
    team,
    title,
    project,
    ...(extra.state && { state: extra.state }),
    ...(extra.labels && { labels: extra.labels }),
    ...(extra.assignee && { assignee: w.addUser("Otra Persona") }),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "clanker-inbox-"));
  store = openStore({ path: join(dir, "clanker.db") });
  defs = createDefs({ store });
  defs.register("flow", z.unknown());
  defs.register("profile", z.unknown());
  defs.save({ kind: "flow", slug: "de-issue-a-pr", scope: "builtin", body: {}, source: "builtin" });
  projects = createProjects({ store, defs });
  issues = createIssues({ store });
  repos = createRepos({ store });
  await connect("acme");
  await connect("clanker-yard");
  trackers = createTrackers({
    local: createLocalTracker({ store }),
    connections: { list: () => connections.list() },
    linear: (account) => createLinearTracker({ connections, account, endpoint: fakes.get(account)!.endpoints.graphql }),
  });
  inbox = createIssueInbox({ store, projects, issues, repos, connections: { list: () => connections.list() }, trackers });
});

afterEach(async () => {
  await Promise.all([...fakes.values()].map((f) => f.close()));
  fakes.clear();
  teams.clear();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const events = (type: string) => store.events.since(0).filter((e) => e.type === type);

describe("mandar una issue al inbox", () => {
  test("con la key sola la busca en cada workspace y la deja en el inbox del suyo, que la cola lanza aunque esté en backlog", async () => {
    addIssue("acme", "otra cosa");
    const issue = addIssue("clanker-yard", "arreglar el login", { state: "Backlog" });

    const sent = await inbox.add({ issue: issue.identifier.toLowerCase() }, "mcp");

    const project = projects.get(sent.project.id)!;
    expect(project).toMatchObject({ kind: "inbox", slug: "inbox-clanker-yard", trackerAccount: "clanker-yard", defaultFlowId: "de-issue-a-pr" });
    expect(sent).toMatchObject({ movedFrom: null, issue: { title: "arreglar el login", status: "backlog", projectId: project.id } });
    expect(events("issue.queued")).toMatchObject([{ origin: "mcp", projectId: project.id, payload: { issueId: sent.issue.id } }]);

    const queue = createProjectQueue({ store, projects, issues, repos, trackers, prs: { get: () => Promise.reject(new Error("no lee PRs")) } });
    expect(await queue.of(project.id)).toMatchObject([{ issue: { id: sent.issue.id }, state: "ready" }]);

    // Mandarla de nuevo no crea otro inbox ni otra issue.
    const again = await inbox.add({ issue: issue.identifier }, "ui");
    expect(again.issue.id).toBe(sent.issue.id);
    expect(projects.list().filter((p) => p.kind === "inbox")).toHaveLength(1);
  });

  test("por URL va al workspace de la URL, y con `repo` ese repo entra al inbox y la issue corre ahí", async () => {
    const appA = repos.add({ name: "app", path: "/tmp/app" });
    const appB = repos.add({ name: "api", path: "/tmp/api" });
    const first = addIssue("acme", "primera");
    await inbox.add({ issue: `https://linear.app/acme/issue/${first.identifier}/primera`, repo: appA }, "ui");
    const second = addIssue("acme", "segunda");

    const sent = await inbox.add({ issue: `https://linear.app/acme/issue/${second.identifier}/segunda`, repo: appB }, "ui");

    const project = projects.get(sent.project.id)!;
    expect(project.slug).toBe("inbox-acme");
    expect(project.repos).toEqual([{ repoId: appA, labels: [] }, { repoId: appB, labels: [] }]);
    expect(issuePlan(store, repos, project, sent.issue)).toMatchObject({ kind: "repos", repoIds: [appB] });
  });

  test("una issue de otro proyecto pasa al inbox, y el sync de ese proyecto no la recupera aunque cambie en Linear", async () => {
    const issue = addIssue("acme", "en un proyecto");
    const w = fakes.get("acme")!.workspace;
    const linear = trackers({ slug: "cola", tracker: "linear", trackerAccount: "acme" })!;
    const cola = projects.create(NewProject.parse({ slug: "cola", name: "Cola", tracker: "linear", trackerRef: issue.project!.id, trackerAccount: "acme" }), "ui");
    await issues.sync(linear, await storedBinding(cola));
    const before = issues.list({ projectId: cola.id })[0]!;

    const sent = await inbox.add({ issue: issue.identifier }, "ui");
    expect(sent).toMatchObject({ movedFrom: cola.id, issue: { id: before.id } });

    w.update(issue, { title: "renombrada" });
    await issues.sync(linear, await storedBinding(cola));
    const inboxProject = projects.get(sent.project.id)!;
    expect(issues.list({ projectId: cola.id })).toEqual([]);
    expect(await issues.hasChanges(linear, await storedBinding(inboxProject))).toBe(true);
    await issues.sync(linear, await storedBinding(inboxProject));
    expect(issues.get(before.id)).toMatchObject({ projectId: inboxProject.id, title: "renombrada" });
  });

  test("el sync del inbox solo relee sus issues: un cambio de otra issue del workspace no lo despierta", async () => {
    const mine = addIssue("acme", "mía");
    const other = addIssue("acme", "ajena");
    const linear = trackers({ slug: "x", tracker: "linear", trackerAccount: "acme" })!;
    const sent = await inbox.add({ issue: mine.identifier }, "ui");
    const project = projects.get(sent.project.id)!;
    await issues.sync(linear, await storedBinding(project));

    fakes.get("acme")!.workspace.update(other, { title: "ajena cambiada" });

    expect(await issues.hasChanges(linear, await storedBinding(project))).toBe(false);
    await issues.sync(linear, await storedBinding(project));
    expect(issues.list({ projectId: project.id }).map((i) => i.title)).toEqual(["mía"]);
  });

  test("sin `repo`, un inbox sin repos toma los registrados: con uno solo, la issue corre ahí", async () => {
    const app = repos.add({ name: "app", path: "/tmp/app" });
    const sent = await inbox.add({ issue: addIssue("acme", "sin repo").identifier }, "ui");

    const project = projects.get(sent.project.id)!;
    expect(project.repos).toEqual([{ repoId: app, labels: [] }]);
    expect(issuePlan(store, repos, project, sent.issue)).toMatchObject({ kind: "repos", repoIds: [app] });
  });

  test("rechaza lo que no se puede lanzar, sin crear el inbox ni tocar la issue", async () => {
    const done = addIssue("acme", "lista", { state: "Done" });
    const taken = addIssue("acme", "de otra", { assignee: "otra" });
    const optedOut = addIssue("acme", "sin clanker", { labels: ["no-clanker"] });
    const repoId = "repo_00000000000000000000000001" as RepoId;

    await expect(inbox.add({ issue: "no es una issue" }, "ui")).rejects.toThrow(/pega su key/);
    await expect(inbox.add({ issue: "ACM-999" }, "ui")).rejects.toThrow(InboxError);
    await expect(inbox.add({ issue: `https://linear.app/otro/issue/${done.identifier}` }, "ui")).rejects.toThrow(/workspace otro de Linear no está conectado/);
    await expect(inbox.add({ issue: done.identifier }, "ui")).rejects.toThrow(/está cerrada en Linear/);
    await expect(inbox.add({ issue: taken.identifier }, "ui")).rejects.toThrow(/asignada a Otra Persona/);
    await expect(inbox.add({ issue: optedOut.identifier }, "ui")).rejects.toThrow(/tiene el label no-clanker/);
    await expect(inbox.add({ issue: taken.identifier, repo: repoId }, "ui")).rejects.toThrow(/No existe el repo/);
    expect(projects.list()).toEqual([]);
    expect(issues.list()).toEqual([]);
  });

  test("una issue con una corrida viva en otro proyecto no se mueve", async () => {
    const issue = addIssue("acme", "corriendo");
    const linear: Tracker = trackers({ slug: "cola", tracker: "linear", trackerAccount: "acme" })!;
    const cola = projects.create(NewProject.parse({ slug: "cola", name: "Cola", tracker: "linear", trackerRef: issue.project!.id, trackerAccount: "acme" }), "ui");
    await issues.sync(linear, await storedBinding(cola));
    const cached = issues.list({ projectId: cola.id })[0]!;
    const flow = defs.save({ kind: "flow", slug: "dev", scope: "user", body: {}, source: "cli" });
    store.db.insert(runs).values({
      id: newId("run"),
      projectId: cola.id,
      subjectType: "issue",
      subjectId: cached.id,
      flowDefId: flow.id,
      flowVersion: flow.version,
      roles: {},
      lane: "dev",
      status: "running",
      writes: true,
      params: {},
      rounds: {},
      startedAt: 1,
    }).run();

    await expect(inbox.add({ issue: issue.identifier }, "ui")).rejects.toThrow(/tiene una corrida viva en Cola/);
    expect(issues.get(cached.id)?.projectId).toBe(cola.id);
  });
});
