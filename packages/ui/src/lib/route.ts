import { AgentSessionId, DecisionId, DefWriteKind, IssueId, LearningId, LearningStatus, RunId, StepRunId } from "@clanker/api"
import type { PrTab } from "@/components/prs/pr-view"
import type { ProjectTab } from "@/components/project/project-view"
import type { RunTab } from "@/components/run/run-view"
import type { StepTab } from "@/components/run/step-panel"
import { MODULES, type Module } from "./app-context"
import type { InboxTab } from "./decisions"
import { readPref } from "./prefs"

export interface Attempt {
  visit: StepRunId | null
  session: string | null
}

export interface RunRoute {
  runTab: RunTab
  stepNode: string | null
  stepTab: StepTab
  attempt: Attempt
}

export interface LibraryRoute {
  kind: DefWriteKind
  id: string | null
  version?: number
  editor?: "form" | "json"
  archived?: boolean
}

export interface Loc extends RunRoute {
  module: Module
  projectList: boolean
  slug: string | null
  issueId: IssueId | null
  runId: RunId | null
  tab: ProjectTab
  inboxTab: InboxTab
  decision: DecisionId | null
  learningTab: LearningStatus
  learning: LearningId | null
  library: LibraryRoute
  prId: string | null
  pr: { tab: PrTab; scope: string }
  review: RunId | null
  reviewRun: RunRoute
}

export const latestAttempt: Attempt = { visit: null, session: null }
export const initialReview: RunRoute = { runTab: "timeline", stepNode: null, stepTab: "transcript", attempt: latestAttempt }
export const initialPr: Loc["pr"] = { tab: "description", scope: "all" }

function readRun(params: URLSearchParams, fallback: RunTab): RunRoute {
  const steps: StepTab[] = ["transcript", "command", "brief", "report", "artifacts", "attempts"]
  const view = params.get("layout")
  return {
    runTab: view === "graph" || view === "timeline" ? view : fallback,
    stepNode: params.get("step") || null,
    stepTab: steps.find(t => t === params.get("panel")) ?? "transcript",
    attempt: {
      visit: StepRunId.safeParse(params.get("visit")).data ?? null,
      session: AgentSessionId.safeParse(params.get("session")).data ?? null,
    },
  }
}

/** La raíz usa las preferencias del dispositivo. Un enlace explícito manda sobre ellas. */
export function initialLocation(mobile: boolean, search = ""): Loc {
  const p = new URLSearchParams(search)
  const view = MODULES.find(m => m === p.get("view"))
  const tab = p.get("tab")
  const loc: Loc = {
    module: view ?? MODULES.find(m => m === readPref<string>("module", "projects")) ?? "projects",
    slug: readPref<string | null>("slug", null), projectList: mobile, tab: "operation",
    issueId: null, runId: null, ...initialReview,
    runTab: readPref<string>("runTab", "graph") === "timeline" ? "timeline" : "graph",
    inboxTab: readPref<string>("inboxTab", "pending") === "resolved" ? "resolved" : "pending",
    decision: null,
    learningTab: LearningStatus.safeParse(readPref("learningsTab", "proposed")).data ?? "proposed",
    learning: null, library: { kind: "flow", id: null },
    prId: null, pr: initialPr, review: null, reviewRun: initialReview,
  }
  if (view === "projects") {
    loc.projectList = p.get("list") === "1"
    if (!loc.projectList) {
      loc.slug = p.get("project") || null
      loc.tab = tab === "summary" || tab === "settings" ? tab : "operation"
      loc.runId = RunId.safeParse(p.get("run")).data ?? null
      if (loc.runId) Object.assign(loc, readRun(p, "graph"))
      else loc.issueId = IssueId.safeParse(p.get("issue")).data ?? null
    }
  } else if (view === "inbox") {
    loc.inboxTab = tab === "resolved" ? "resolved" : "pending"
    loc.decision = DecisionId.safeParse(p.get("decision")).data ?? null
  } else if (view === "learnings") {
    loc.learningTab = LearningStatus.safeParse(tab).data ?? "proposed"
    loc.learning = LearningId.safeParse(p.get("learning")).data ?? null
  } else if (view === "flows") {
    loc.library = { kind: DefWriteKind.safeParse(tab).data ?? "flow", id: p.get("def") || null }
    const version = Number(p.get("version"))
    const editor = p.get("editor")
    if (loc.library.id && Number.isSafeInteger(version) && version > 0) loc.library.version = version
    if (loc.library.id && (editor === "form" || editor === "json")) loc.library.editor = editor
    if (p.get("archived") === "1") loc.library.archived = true
  } else if (view === "prs") {
    loc.prId = p.get("pr") || null
    loc.pr = {
      tab: tab === "files" || tab === "commits" || tab === "proposal" ? tab : "description",
      scope: p.get("commit") || "all",
    }
  } else if (view === "reviews") {
    loc.review = RunId.safeParse(p.get("run")).data ?? null
    loc.reviewRun = readRun(p, "timeline")
  }
  return loc
}

/** Solo la vista visible identifica una entrada. El resto queda en history.state. */
export function routeUrl(l: Loc): string {
  const p = new URLSearchParams({ view: l.module })
  const run = (id: RunId, route: RunRoute) => {
    p.set("run", id)
    p.set("layout", route.runTab)
    if (route.stepNode) {
      p.set("step", route.stepNode)
      p.set("panel", route.stepTab)
      if (route.attempt.visit) p.set("visit", route.attempt.visit)
      if (route.attempt.session) p.set("session", route.attempt.session)
    }
  }
  if (l.module === "projects") {
    if (l.projectList) p.set("list", "1")
    else {
      if (l.slug) p.set("project", l.slug)
      if (l.tab !== "operation") p.set("tab", l.tab)
      if (l.runId) run(l.runId, l)
      else if (l.issueId) p.set("issue", l.issueId)
    }
  } else if (l.module === "inbox") {
    p.set("tab", l.inboxTab)
    if (l.decision) p.set("decision", l.decision)
  } else if (l.module === "learnings") {
    p.set("tab", l.learningTab)
    if (l.learning) p.set("learning", l.learning)
  } else if (l.module === "flows") {
    p.set("tab", l.library.kind)
    if (l.library.id) p.set("def", l.library.id)
    if (l.library.version) p.set("version", String(l.library.version))
    if (l.library.editor) p.set("editor", l.library.editor)
    if (l.library.archived) p.set("archived", "1")
  } else if (l.module === "prs" && l.prId) {
    p.set("pr", l.prId)
    p.set("tab", l.pr.tab)
    if (l.pr.scope !== "all") p.set("commit", l.pr.scope)
  } else if (l.module === "reviews" && l.review) run(l.review, l.reviewRun)
  return `?${p}`
}

export const sameLoc = (a: Loc, b: Loc) => routeUrl(a) === routeUrl(b)
