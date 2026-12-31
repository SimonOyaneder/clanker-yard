import { type Breaker, type CachedIssue, type CachedPr, type ChatId, type ClankerProject, type ClaudeStatus, type CodexStatus, type Connection, type Decision, type DefChange, type DefIssue, type DefRecord, type Event, FlowDef, type IssueId, type Lanes, type Learning, type LearningPatch, type NewLearning, type PackInfo, Profile, type PrRef, ProjectConfig, type ProjectDefaults, type ProjectId, type QueueEntry, type Repo, Role, Run, type RunDetail, type Step, type Worktree } from "@clanker/api"
import type { AppData, ChatData, RepoRow } from "@/app-data"
import { seedPrChats, type SeedPrChat } from "@/demo/seed-chats"
import { SEED_REBASE, SEED_TECHLEAD } from "@/demo/seed-flows"
import { buildOpenPrs, seedCommitDiff, seedPrDetail } from "@/demo/seed-prs"
import { openPrsOf } from "@/lib/prs/prs"
import { aggregate, seedClosedRuns } from "@/demo/seed-metrics"
import { seedStep, transcriptPage, type StepSeed } from "@/demo/seed-steps"

// Ids con la forma de los del core (prefijo + 26 caracteres de ULID).
const id = <P extends string>(prefix: P, n: number) => `${prefix}_${String(n).padStart(26, "0")}` as `${P}_${string}`

// Los proyectos de Linear de ejemplo: los de la persona primero, como los ordena el core.
const TRACKER_PROJECTS = [
  { ref: { tracker: "linear" as const, id: "5d1c0a52-7a58-4f43-9a0e-0c7f5b2f1a01" }, name: "Boundaries de engines", mine: true },
  { ref: { tracker: "linear" as const, id: "0a9e3c1b-2f6d-4b88-8d57-7e0d4c9a3b02" }, name: "SOPORTE", mine: true },
  { ref: { tracker: "linear" as const, id: "c43b8e70-91d2-4e0c-a6f5-3b1e8d2f6c03" }, name: "Facturación mensual", mine: false },
  { ref: { tracker: "linear" as const, id: "9e72d4a8-6b15-4c39-b0a2-5f8c1d7e4a04" }, name: "Limpieza de feature flags", mine: false },
]

export function createMemoryAppData(now = Date.now()): AppData & ChatData {
  let manualReviewStarted = false
  let reviewDelay = 5
  const enabledReviewRepos = new Set(["octocat/demo"])
  const min = (m: number) => now - m * 60_000
  let nextId = 100

  const projects: ClankerProject[] = [
    {
      id: id("prj", 1),
      slug: "boundaries-de-engines",
      name: "Boundaries de engines",
      kind: "tracker",
      tracker: "linear",
      trackerRef: TRACKER_PROJECTS[0]!.ref.id,
      trackerAccount: "clanker-yard",
      defaultFlowId: "de-issue-a-pr",
      defaultProfileId: "medio",
      profileRouting: null,
      repos: [],
      queueFilter: {},
      conventions: {},
      parallel: 1,
      stackOn: "ci_green",
      maxStackDepth: null,
      maintenancePaused: false,
      stackMode: "remote",
      statusMapping: {},
      status: "active",
      flowParams: {},
      maxCostUsd: null,
    },
    {
      id: id("prj", 2),
      slug: "soporte",
      kind: "tracker",
      name: "SOPORTE",
      tracker: "linear",
      trackerRef: TRACKER_PROJECTS[1]!.ref.id,
      trackerAccount: "clanker-yard",
      defaultFlowId: "de-issue-a-pr",
      defaultProfileId: "eco",
      profileRouting: null,
      repos: [],
      queueFilter: {},
      conventions: {},
      parallel: 2,
      stackOn: "ci_green",
      maxStackDepth: null,
      maintenancePaused: false,
      stackMode: "remote",
      statusMapping: {},
      status: "paused",
      flowParams: {},
      maxCostUsd: null,
    },
  ]

  const issue = (n: number, projectId: ProjectId, key: string, title: string, status: CachedIssue["status"] = "todo"): CachedIssue => ({
    id: id("iss", n),
    projectId,
    ref: { tracker: "linear", id: key, key, url: `https://linear.app/acme/issue/${key}` },
    project: "boundaries",
    title,
    body: "",
    status,
    rawStatus: status,
    priority: 0,
    labels: [],
    relations: { blocks: [], blockedBy: [], related: [] },
    updatedAt: min(60),
  })
  const issues: CachedIssue[] = [
    issue(1, projects[0]!.id, "ENG-9178", "Separar el cálculo de comisiones por organización", "in_progress"),
    issue(2, projects[0]!.id, "ENG-9175", "Prohibir imports cruzados entre engines", "done"),
    issue(3, projects[0]!.id, "ENG-9183", "Lint de imports entre engines"),
    issue(4, projects[0]!.id, "ENG-9190", "Reglas de boundaries para engines nuevas"),
    issue(5, projects[1]!.id, "TW-31", "Arreglar el scroll del listado de cuentas"),
  ]

  const step = (n: number, nodeId: string, status: Step["status"], extra: Partial<Step> = {}): Step => ({
    id: id("stp", n),
    nodeId,
    visit: 1,
    round: 0,
    attempt: 0,
    status,
    outcome: status === "done" ? "ok" : null,
    outputHash: null,
    error: null,
    notBefore: null,
    costMicros: 0,
    startedAt: null,
    endedAt: null,
    ...extra,
  })
  // Un paso que corrió entre `from` y `to` minutos atrás (`to` omitido: sigue corriendo).
  const ran = (from: number, to?: number): Pick<Step, "startedAt" | "endedAt"> => ({ startedAt: min(from), endedAt: to === undefined ? null : min(to) })

  const run = (n: number, issueN: number, status: Run["status"], startedMinAgo: number, steps: Step[], extra: Partial<RunDetail> = {}): RunDetail => {
    const flowDef = SEED_TECHLEAD
    return {
      id: id("run", n),
      projectId: issues[issueN - 1]!.projectId,
      parentRunId: null,
      borrowedFromRunId: null,
      flow: { slug: flowDef.id, version: 1 },
      subject: { type: "issue", id: issues[issueN - 1]!.id },
      lane: "dev",
      status,
      parkReason: null,
      outcome: status === "done" ? "done" : null,
      params: { base: "main", reviewRounds: 3, checkRounds: 3 },
      rounds: {},
      costMicros: steps.reduce((sum, s) => sum + s.costMicros, 0),
      startedAt: min(startedMinAgo),
      endedAt: status === "done" || status === "failed" ? min(startedMinAgo - 12) : null,
      steps,
      flowDef,
      workspace: { repo: "api", branch: `ba-${issueN}`, base: "main" },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...extra,
    }
  }

  const runs: RunDetail[] = [
    // En curso: una vuelta de review ya tomada y las reviews de la segunda pasada corriendo.
    run(
      1,
      1,
      "running",
      24,
      [
        step(1, "ws", "done", ran(24, 23.5)),
        step(2, "plan", "done", { costMicros: 400_000, ...ran(23.5, 20) }),
        step(3, "implement", "done", { costMicros: 1_200_000, ...ran(20, 12) }),
        step(4, "checks", "done", { ...ran(12, 10.5) }),
        step(5, "reviews", "done", { outcome: "changes", ...ran(10.5, 7) }),
        step(6, "rv-bugs", "done", { outcome: "changes", costMicros: 260_000, ...ran(10.5, 7.5) }),
        step(7, "rv-tests", "done", { costMicros: 120_000, ...ran(10.5, 8) }),
        step(8, "rv-patterns", "done", { costMicros: 100_000, ...ran(10.5, 8.5) }),
        step(9, "rv-lore", "done", { costMicros: 90_000, ...ran(10.5, 9) }),
        step(10, "fix", "done", { round: 1, costMicros: 640_000, ...ran(7, 3) }),
        step(11, "checks", "done", { visit: 2, ...ran(3, 2) }),
        step(12, "reviews", "waiting", { visit: 2, ...ran(2) }),
        step(13, "rv-bugs", "running", { visit: 2, costMicros: 310_000, ...ran(2) }),
        step(14, "rv-tests", "done", { visit: 2, costMicros: 120_000, ...ran(2, 0.6) }),
        step(15, "rv-patterns", "done", { visit: 2, costMicros: 100_000, ...ran(2, 0.8) }),
        step(16, "rv-lore", "done", { visit: 2, costMicros: 90_000, ...ran(2, 1) }),
      ],
      { rounds: { review: 1 }, usage: { input: 410_000, output: 380_000, cacheRead: 4_900_000, cacheWrite: 520_000 } },
    ),
    // Terminada: sin vueltas, hasta el PR y el feedback externo.
    run(
      2,
      2,
      "done",
      180,
      [
        step(17, "ws", "done", ran(180, 179.5)),
        step(18, "plan", "done", { costMicros: 300_000, ...ran(179.5, 176) }),
        step(19, "implement", "done", { costMicros: 2_100_000, ...ran(176, 160) }),
        step(20, "checks", "done", ran(160, 158)),
        step(21, "reviews", "done", ran(158, 154)),
        step(22, "rv-bugs", "done", { costMicros: 210_000, ...ran(158, 155) }),
        step(23, "rv-tests", "done", { costMicros: 120_000, ...ran(158, 156) }),
        step(24, "rv-patterns", "done", { costMicros: 100_000, ...ran(158, 156.5) }),
        step(25, "rv-lore", "done", { costMicros: 90_000, ...ran(158, 157) }),
        step(26, "sync", "done", { outcome: "same", ...ran(154, 153.5) }),
        step(27, "commit", "done", { costMicros: 150_000, ...ran(153.5, 151) }),
        step(28, "publish", "done", ran(151, 150)),
        step(29, "feedback", "done", { outcome: "done", ...ran(150, 168) }),
      ],
      { usage: { input: 220_000, output: 260_000, cacheRead: 2_300_000, cacheWrite: 310_000 } },
    ),
    run(3, 3, "parked", 50, [step(30, "ws", "done", ran(50, 49.5)), step(31, "plan", "done", { costMicros: 350_000, ...ran(49.5, 46) }), step(32, "implement", "failed", { error: "tope de gasto excedido", costMicros: 3_000_000, ...ran(46, 38) })], {
      parkReason: "needs_human",
      usage: { input: 120_000, output: 90_000, cacheRead: 1_100_000, cacheWrite: 90_000 },
    }),
    // Estacionada en un gate: espera que alguien apruebe antes de seguir.
    run(4, 4, "parked", 35, [step(33, "ws", "done", ran(35, 34.5)), step(34, "plan", "done", { costMicros: 280_000, ...ran(34.5, 31) })], {
      parkReason: "gate",
      usage: { input: 60_000, output: 40_000, cacheRead: 500_000, cacheWrite: 40_000 },
    }),
  ]

  // La bandeja: una decisión de cada tipo, dos de ellas bloqueantes y una resuelta hoy. `resolveDecision` solo
  // cierra la decisión y mueve la corrida estacionada, como lo hace el core.
  const decision = (n: number, d: Pick<Decision, "kind" | "title" | "body"> & Partial<Decision>): Decision => ({
    id: id("dec", n),
    projectId: null,
    runId: null,
    stepRunId: null,
    subject: null,
    options: [],
    status: "pending",
    resolution: null,
    resolvedBy: null,
    createdAt: min(10),
    resolvedAt: null,
    ...d,
  })
  const on = (runN: number) => {
    const r = runs[runN - 1]!
    return { projectId: r.projectId, runId: r.id, subject: r.subject }
  }
  const decisions: Decision[] = [
    decision(1, {
      kind: "gate",
      title: "¿Publico el PR de ENG-9190 como draft?",
      body: "draft: Publicar como draft y pedir /review\nready: Publicar listo para revisar\nskip: No publicar todavía\n\nLos checks pasaron. Falta decidir si el PR está listo para revisión humana.",
      options: ["draft", "ready", "skip"],
      createdAt: min(4),
      ...on(4),
    }),
    decision(2, {
      kind: "needs_human",
      title: "La corrida llegó a su tope",
      body: "La corrida gastó US$ 3,35 y su tope es US$ 3. Continuar le suma otra vez el tope; cancelar la termina.",
      options: ["continue", "cancel"],
      createdAt: min(38),
      ...on(3),
    }),
    decision(3, {
      kind: "review_note",
      title: "Quedan 🔴/🟡 tras las rondas de review",
      body: "🔴 `rv-bugs`: el scope por organización no cubre el caso sin modelo.\n🟡 `rv-patterns`: el nombre del helper no sigue el de los engines vecinos.",
      createdAt: min(75),
      ...on(2),
      stepRunId: runs[1]!.steps[0]?.id ?? null,
    }),
    decision(4, {
      kind: "alert",
      title: "La conexión de Linear venció",
      body: "El refresh token de Linear ya no vale: las issues no se sincronizan hasta que vuelvas a conectar la cuenta.",
      createdAt: min(130),
    }),
    decision(5, {
      kind: "note",
      title: "Aprendizaje propuesto: correr los checks antes del commit",
      body: "En las últimas 4 corridas el commit falló por lint. Propongo agregar `recipe.check` antes de `commit` en el flujo.",
      options: ["Aprobar", "Editar", "Descartar"],
      projectId: projects[1]!.id,
      createdAt: min(1500),
    }),
    decision(6, {
      kind: "gate",
      title: "¿Publico el PR de ENG-9175?",
      body: "draft: Publicar como draft y pedir /review\nready: Publicar listo para revisar",
      options: ["draft", "ready"],
      status: "answered",
      resolution: { option: "draft" },
      resolvedBy: "ui",
      createdAt: min(200),
      resolvedAt: min(190),
      ...on(2),
    }),
    decision(7, {
      kind: "question",
      title: "¿El helper va en el engine o en el core?",
      body: "El agente dejó dos opciones y siguió con la más conservadora.",
      createdAt: min(90),
      ...on(2),
    }),
  ]
  // El detalle de cada paso se arma al pedirlo: `seedStep` es determinista, así que repetirlo da lo mismo.
  const seeds = new Map<string, StepSeed>()
  const seedOf = (stepId: string): StepSeed => {
    const cached = seeds.get(stepId)
    if (cached) return cached
    for (const r of runs) {
      const found = r.steps.find((st) => st.id === stepId)
      if (!found) continue
      const seed = seedStep(found, Number(stepId.slice(-4)), r.flowDef.nodes[found.nodeId], found.startedAt ?? now)
      seeds.set(stepId, seed)
      return seed
    }
    throw new Error(`No existe el paso ${stepId}`)
  }
  // Conexiones de ejemplo: GitHub en regla, Linear vencida y Claude sin configurar.
  const day = 86_400_000
  // Learnings de los tres orígenes y los cuatro estados. Aprobar, rechazar y editar siguen las reglas del core.
  const learning = (n: number, l: Pick<Learning, "text" | "status" | "source"> & Partial<Learning>): Learning => ({
    id: id("lrn", n),
    projectId: projects[0]!.id,
    repoId: null,
    roles: [],
    tags: [],
    sourceRunId: null,
    createdAt: min(60 * n),
    ...l,
  })
  const learnings: Learning[] = [
    learning(1, { text: "El scope por organización se pasa siempre explícito: ningún query de un engine lee `Current.organization`.", status: "proposed", source: "agent", roles: ["review-bugs"], sourceRunId: runs[1]!.id }),
    learning(2, { text: "Antes de tocar un engine, correr `bin/boundaries check` para ver qué dependencias ya están prohibidas.", status: "proposed", source: "import" }),
    learning(3, { text: "Los specs de un engine no cargan fixtures de otro: se arman con las factories del propio engine.", status: "proposed", source: "import", roles: ["dev", "review-tests"] }),
    learning(4, { text: "Nombrar los helpers de boundaries con el sufijo del engine dueño, como los vecinos.", status: "proposed", source: "agent", roles: ["review-patterns"], sourceRunId: runs[1]!.id }),
    learning(5, { text: "El CLI viejo del loop se llamaba con `loop run`; en Yard es `clanker runs start`.", status: "proposed", source: "import" }),
    learning(6, { text: "Usar `recipe.check` antes de `commit`: en las últimas corridas el commit falló por lint.", status: "proposed", source: "human", projectId: projects[1]!.id }),
    learning(7, { text: "Cada PR de la cadena sale sobre la rama del anterior, no sobre main.", status: "approved", source: "import", tags: ["stack"] }),
    learning(8, { text: "No mergear con `gh pr merge`: el pack comenta su comando y el merge lo hace el bot.", status: "approved", source: "human", roles: ["committer"] }),
    learning(9, { text: "El hook de pre-commit tarda 40 s: no lo saltes, espéralo.", status: "rejected", source: "agent", sourceRunId: runs[2]!.id }),
    learning(10, { text: "Las migraciones se generan con `--name`, nunca con el nombre aleatorio.", status: "archived", source: "import" }),
  ]
  const needLearning = (learningId: string) => {
    const found = learnings.find((l) => l.id === learningId)
    if (!found) throw new Error(`No existe el learning ${learningId}.`)
    return found
  }

  const connections: Connection[] = [
    { provider: "github", account: "octocat", scopes: ["repo"], status: "active", expiresAt: now + 60 * day, expiresSoon: false, auth: "pat" },
    { provider: "linear", account: "clanker-yard", scopes: ["read", "write"], status: "expired", expiresAt: now - 2 * day },
    { provider: "codex", account: "subscription", scopes: ["plan:plus"], status: "active" },
  ]
  // Codex conectado con las dos ventanas del plan Plus: 5 h y 7 días.
  let codexStatus: CodexStatus | null = {
    state: "ready",
    version: "0.169.1",
    plan: "plus",
    usage: {
      windows: [
        { id: "codex:primary", windowMins: 300, usedPercent: 23, resetsAt: now + 3 * 3_600_000 },
        { id: "codex:secondary", windowMins: 10_080, usedPercent: 61, resetsAt: now + 4 * day },
      ],
    },
  }
  const connect = (c: Connection) => {
    const at = connections.findIndex((x) => x.provider === c.provider && x.account === c.account)
    if (at >= 0) connections[at] = c
    else connections.push(c)
    return c
  }
  const def = (kind: DefRecord["kind"], slug: string, body: unknown, extra: Partial<DefRecord> = {}): DefRecord => ({
    id: id("def", nextId++),
    kind,
    slug,
    scope: "builtin",
    repoId: null,
    archivedAt: null,
    currentVersion: 1,
    version: 1,
    body,
    source: "builtin",
    createdAt: min(600),
    ...extra,
  })
  const roleBody = (prompt: string, mode: string) => ({
    prompt,
    context: [],
    modes: { [mode]: { instructions: `Haz el trabajo del modo ${mode}.`, report: { type: "object" }, outcomes: ["ok"], session: "new" } },
  })
  const defsStore: DefRecord[] = [
    ...[SEED_TECHLEAD, SEED_REBASE].map((flow) => def("flow", flow.id, flow, flow === SEED_TECHLEAD ? { currentVersion: 3, version: 3 } : {})),
    def("role", "dev", roleBody("Eres quien implementa la issue.", "implement")),
    def("role", "review-bugs", roleBody("Buscas bugs de producción en el cambio.", "review")),
    def("role", "review-tests", roleBody("Revisas los tests del cambio.", "review")),
    def("role", "review-patterns", roleBody("Revisas patrones y simplicidad.", "review")),
    def("role", "review-lore", roleBody("Revisas el cambio contra el lore del equipo.", "review")),
    def("role", "committer", roleBody("Armas los commits y el PR.", "plan")),
    def("profile", "eco", { roles: { dev: { model: "sonnet", effort: "high" }, "review-bugs": { model: "sonnet" }, "review-tests": { model: "haiku" } } }),
    def("profile", "medio", { roles: { dev: { model: "sonnet", effort: "medium" }, "review-bugs": { model: "sonnet" }, "review-tests": { model: "haiku", effort: "high" }, committer: { model: "sonnet" } } }),
    def("context", "lore", { description: "Lecciones de reviews anteriores", refs: ["rule:lore"] }),
    def("context", "commits", { description: "Cómo se hacen los commits", refs: ["skill:commit"] }),
  ]
  // Los bodies de las versiones guardadas desde `updateDef`, por def.
  const bodies = new Map<string, Map<number, { body: unknown; source: string; createdAt: number }>>()
  const checkBody = (kind: DefRecord["kind"], slug: string, body: unknown): { parsed: unknown; errors: DefIssue[] } => {
    const schema = kind === "flow" ? FlowDef : kind === "role" ? Role : Profile
    const result = schema.safeParse(body)
    if (!result.success) return { parsed: undefined, errors: result.error.issues.map(({ path, message }) => ({ path: path.map(String).join("."), message })) }
    const errors: DefIssue[] = []
    if (kind === "flow") {
      const flow = result.data as FlowDef
      if (flow.id !== slug) errors.push({ path: "id", message: `el id del flujo es "${flow.id}" y debe ser su slug "${slug}"` })
      for (const [nodeId, node] of Object.entries(flow.nodes)) {
        if (node.type === "agent" && !defsStore.some((d) => d.kind === "role" && d.slug === node.role && d.archivedAt === null)) errors.push({ path: `nodes.${nodeId}.role`, message: `no existe el rol "${node.role}"` })
      }
    }
    return { parsed: result.data, errors }
  }
  const needDef = (kind: DefRecord["kind"], defId: string) => {
    const found = defsStore.find((d) => d.kind === kind && d.id === defId)
    if (!found) throw new Error(`No existe el ${kind} ${defId}.`)
    return found
  }
  const writableDef = (kind: DefRecord["kind"], defId: string) => {
    const found = needDef(kind, defId)
    if (found.scope === "builtin" || found.scope === "pack") throw new Error(`El ${kind} "${found.slug}" viene incluido: no se archiva ni se edita. Duplícalo para tener uno tuyo.`)
    return found
  }

  const repoRows: RepoRow[] = (
    [
      ["api", { status: "found" }, { ok: true, at: min(90) }],
      ["web", { status: "missing" }, null],
      ["infra", { status: "invalid", message: 'checks.0: "lint" no está en commands (no hay ninguno).' }, { ok: false, at: min(600) }],
    ] as const
  ).map(([name, recipe, lastTest], i): RepoRow => {
    const repo: Repo = { id: id("repo", i + 1), name, path: `/Users/dev/${name}`, remote: `acme/${name}`, defaultBranch: "main", mergeStrategy: null }
    return { repo, recipe, lastTest }
  })
  // Lo que el usuario saltó o subió en la cola, que `queue` refleja.
  const skipped = new Set<IssueId>()
  // Los topes por defecto del core: dev 4, mantenimiento 2.
  const capacities = { dev: 4, maintenance: 2 }
  const defaults: ProjectDefaults = { defaultFlowId: null, defaultProfileId: null, profileRouting: null, parallel: 1, maxCostUsd: null }
  // Worktrees de ejemplo: uno terminado que se puede borrar, uno terminado con trabajo sin pushear y uno con su PR abierto.
  const demoRepo = "repo_01JD00000000000000000000R1" as const
  let worktreesStore: Worktree[] = [
    { id: "ws_01JD00000000000000000000W1", repoId: demoRepo, repo: "pacioli", branch: "ba-9198-host-interfaces", path: "/datos/worktrees/pacioli/ba-9198-host-interfaces", state: "archived", runId: null, archivedAt: Date.UTC(2026, 11, 10), pr: { number: 4612, state: "merged" }, blocked: null },
    { id: "ws_01JD00000000000000000000W2", repoId: demoRepo, repo: "pacioli", branch: "ba-9214-desacoplar-spei", path: "/datos/worktrees/pacioli/ba-9214-desacoplar-spei", state: "archived", runId: null, archivedAt: Date.UTC(2026, 11, 11), pr: { number: 4620, state: "closed" }, blocked: "tiene commits sin pushear" },
    { id: "ws_01JD00000000000000000000W3", repoId: demoRepo, repo: "pacioli", branch: "ba-10084-evitar-recrear-cuentas", path: "/datos/worktrees/pacioli/ba-10084-evitar-recrear-cuentas", state: "idle", runId: null, archivedAt: null, pr: { number: 4701, state: "open" }, blocked: null },
  ]
  let packsStore: PackInfo[] = [{ id: "base", version: 2, origin: "factory", activate: { githubOrgs: ["base-org"], trackerWorkspaces: ["base"] } }]
  const lanesNow = (): Lanes => {
    const holding = (lane: Run["lane"]) => runs.filter((r) => r.lane === lane && (r.status === "running" || r.status === "waiting" || r.status === "paused")).length
    return { dev: { active: holding("dev"), capacity: capacities.dev }, maintenance: { active: holding("maintenance"), capacity: capacities.maintenance } }
  }
  const boosted: IssueId[] = []
  const breakers: Breaker[] = []
  const prs: CachedPr[] = buildOpenPrs(now)
  const prOf = (ref: PrRef): CachedPr => {
    const found = prs.find((p) => p.ref?.repo === ref.repo && p.ref.number === ref.number)
    if (!found?.state) throw new Error(`El core no conoce el PR ${ref.repo}#${ref.number}`)
    return found
  }
  const projectOf = (projectId: ProjectId) => projects.find((p) => p.id === projectId)
  const reviewFlow = FlowDef.parse({ schema: 1, id: "incoming-review", name: "Revisar un PR asignado", lane: "maintenance",
    trigger: { type: "manual" }, params: {}, start: "snapshot", nodes: {
      snapshot: { type: "action", action: "incoming.snapshot", args: {}, on: { ok: "review" } },
      review: { type: "agent", role: "incoming-lead", mode: "review", brief: {}, on: { ok: "draft" } },
      draft: { type: "action", action: "incoming.draft", args: {}, on: { ok: "@done" } },
    } })
  const reviewRuns = [19, 24, 42].map(number => {
    const done = number === 24
    return run(number, 1, done ? "done" : "running", 16, [
      step(number * 10, "snapshot", "done", ran(16, 15)),
      step(number * 10 + 1, "review", done ? "done" : "running", ran(15, done ? 5 : undefined)),
      ...(done ? [step(number * 10 + 2, "draft", "done", ran(5, 4))] : []),
    ], { projectId: null, flowDef: reviewFlow, flow: { slug: reviewFlow.id, version: 1 }, lane: "maintenance", workspace: null, subject: { type: "pr", id: `octocat/demo#${number}` } })
  })
  const detailOf = (runId: string) => {
    const found = runs.find((r) => r.id === runId) ?? reviewRuns.find(r => r.id === runId)
    if (!found) throw new Error(`No existe la corrida ${runId}`)
    return found
  }

  /** Cambia la corrida sin mutar la anterior: lo que la UI ya leyó no se mueve a escondidas. */
  const update = (runId: string, change: (r: RunDetail) => Partial<RunDetail>): RunDetail => {
    const at = runs.findIndex((r) => r.id === runId)
    const updated = { ...runs[at]!, ...change(runs[at]!) }
    runs[at] = updated
    return updated
  }
  const OPEN: Step["status"][] = ["pending", "leased", "running", "waiting"]
  const cancelOpen = (steps: Step[]): Step[] => steps.map((st) => (OPEN.includes(st.status) ? { ...st, status: "canceled", error: "Lo canceló una persona." } : st))
  const chats = seedPrChats(prs, now)
  const history: Event[] = []
  const subscribers = new Set<(event: Event) => void>()
  const timers = new Map<ChatId, ReturnType<typeof setTimeout>>()
  const turns = new Map<ChatId, number>()
  const revisions = new Map(chats.map((seed) => [seed.chat.id, seed.proposal?.rev ?? 0]))
  const snapshot = <T,>(value: T): T => structuredClone(value)
  const proposalTemplate = snapshot(chats.find((seed) => seed.proposal)!.proposal!)
  const needChat = (chatId: ChatId) => {
    const found = chats.find((item) => item.chat.id === chatId)
    if (!found) throw new Error(`No existe el chat ${chatId}.`)
    return found
  }
  const emitChat = (seed: SeedPrChat, type: Extract<Event["type"], `chat.${string}`>) => {
    const event: Event = { seq: history.length + 1, ts: Date.now(), type, origin: "core", subject: { type: "pr", id: seed.chat.prId }, payload: { chatId: seed.chat.id, prId: seed.chat.prId } }
    history.push(event)
    for (const notify of subscribers) notify(event)
  }
  const stopTimer = (chatId: ChatId) => {
    clearTimeout(timers.get(chatId))
    timers.delete(chatId)
  }
  const addMessage = (seed: SeedPrChat, role: "user" | "assistant" | "system", text: string) => {
    seed.messages.push({ id: `${seed.chat.id}-message-${nextId++}`, role, text, at: Date.now() })
  }
  const resultOf = (seed: SeedPrChat): NonNullable<NonNullable<SeedPrChat["proposal"]>["result"]> => {
    const parent = prs.find((pr) => pr.id === seed.chat.prId)!
    const children = prs.filter((pr) => pr.parents.includes(parent.id) || (parent.state && pr.repo === parent.repo && pr.state?.baseRef === parent.state.headRef))
    return { sha: "c".repeat(40), children: children.map((child, index) => index === 0
      ? { prId: child.id, status: "restacked", head: "d".repeat(40) }
      : { prId: child.id, status: "conflict", files: ["app/models/entry_index.rb"], failures: "Conflicto al actualizar la base. La branch del hijo se conservó." }) }
  }
  const advanceChat = (seed: SeedPrChat) => {
    if (seed.proposal?.status === "applying") {
      seed.proposal = { ...seed.proposal, status: "applied", result: resultOf(seed) }
      addMessage(seed, "system", "Propuesta aplicada. Revisa el resultado del restack de los hijos antes de continuar.")
      emitChat(seed, "chat.message")
      emitChat(seed, "chat.apply_finished")
      return
    }
    if (!seed.chat.busy) return
    const tick = (turns.get(seed.chat.id) ?? 0) + 1
    turns.set(seed.chat.id, tick)
    const last = seed.messages.at(-1)!
    if (last.role !== "assistant") addMessage(seed, "assistant", "Estoy revisando el diff")
    else last.text = tick < 3 ? "Estoy revisando el diff y los tests del PR" : "Revisé el diff y los tests del PR. La validación debe cubrir el caso sin entradas."
    seed.chat.costMicros += 4_000
    emitChat(seed, "chat.message")
    if (tick >= 3) {
      seed.chat.busy = false
      const request = seed.messages.findLast((message) => message.role === "user")?.text ?? ""
      if (!/explica|sin (?:modificar|cambios)/i.test(request)) {
        const pr = prs.find((item) => item.id === seed.chat.prId)!
        const rev = (revisions.get(seed.chat.id) ?? 0) + 1
        revisions.set(seed.chat.id, rev)
        seed.proposal = { ...snapshot(proposalTemplate), rev, baseSha: pr.state?.headSha ?? "9f2c4e1ab7d03c55e18f0b6a2d4c7e9f01b3a5c8", status: "draft", runId: undefined, result: undefined }
        seed.messages.at(-1)!.proposalRev = seed.proposal.rev
        emitChat(seed, "chat.proposal")
      }
      emitChat(seed, "chat.turn_finished")
    }
  }
  const schedule = () => {
    if (!subscribers.size) return
    for (const seed of chats) {
      if (timers.has(seed.chat.id) || (!seed.chat.busy && seed.proposal?.status !== "applying")) continue
      timers.set(seed.chat.id, setTimeout(() => {
        timers.delete(seed.chat.id)
        advanceChat(seed)
        schedule()
      }, seed.proposal?.status === "applying" ? 6000 : 2000))
    }
  }
  const ownerOf = (stepId: string) => {
    const owner = runs.find((r) => r.steps.some((st) => st.id === stepId))
    if (!owner) throw new Error(`No existe el paso ${stepId}`)
    return { run: owner, step: owner.steps.find((st) => st.id === stepId)! }
  }
  const setProjectStatus = (projectId: ProjectId, status: ClankerProject["status"]) => {
    const found = projectOf(projectId)
    if (!found) throw new Error(`No existe el proyecto ${projectId}`)
    if (found.status === "archived") throw new Error(`El proyecto ${found.name} está archivado.`)
    found.status = status
    return { ...found }
  }

  return {
    chat: async ({ prId }) => {
      const found = chats.find((item) => item.chat.prId === prId)
      if (!found) throw new Error(`No existe el PR ${prId}.`)
      return snapshot({ chat: found.chat, messages: found.messages, proposal: found.proposal })
    },
    sendChat: async ({ chatId, text, runtime, model, effort }) => {
      const seed = needChat(chatId)
      if (seed.runtimeError) throw new Error(seed.runtimeError)
      if (!text.trim()) throw new Error("Escribe un mensaje para el agente.")
      if (seed.chat.busy || seed.proposal?.status === "applying") throw new Error("Espera a que termine la operación en curso.")
      seed.chat = { ...seed.chat, busy: true, ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
      addMessage(seed, "user", text.trim())
      turns.set(chatId, 0)
      emitChat(seed, "chat.message")
      emitChat(seed, "chat.turn_started")
      schedule()
      return snapshot(seed.chat)
    },
    interruptChat: async ({ chatId }) => {
      const seed = needChat(chatId)
      if (seed.chat.busy) {
        stopTimer(chatId)
        seed.chat.busy = false
        addMessage(seed, "system", "Respuesta interrumpida. Puedes enviar otro mensaje para continuar.")
        emitChat(seed, "chat.message")
        emitChat(seed, "chat.turn_finished")
      }
      return snapshot(seed.chat)
    },
    resetChat: async ({ chatId }) => {
      const seed = needChat(chatId)
      if (seed.proposal?.status === "applying") throw new Error("Espera a que termine la aplicación antes de reiniciar el chat.")
      stopTimer(chatId)
      turns.delete(chatId)
      seed.messages = []
      seed.proposal = null
      seed.chat = { ...seed.chat, busy: false, costMicros: 0 }
      emitChat(seed, "chat.message")
      emitChat(seed, "chat.proposal")
      return snapshot(seed.chat)
    },
    chatProposal: async ({ chatId, rev }) => {
      const seed = needChat(chatId)
      if (seed.proposal?.rev !== rev) throw new Error("La propuesta cambió. Actualiza el chat y vuelve a abrirla.")
      return snapshot({ patch: seed.patch, files: seed.proposal.files })
    },
    discardProposal: async ({ chatId }) => {
      const seed = needChat(chatId)
      if (seed.chat.busy || seed.proposal?.status === "applying") throw new Error("Espera a que termine la operación antes de descartar.")
      if (seed.proposal) seed.proposal = { ...seed.proposal, status: "discarded" }
      emitChat(seed, "chat.proposal")
      return snapshot(seed.chat)
    },
    applyProposal: async ({ chatId, rev }) => {
      const seed = needChat(chatId)
      if (!seed.chat.canApply) throw new Error(seed.chat.applyReason ?? "No se puede aplicar esta propuesta.")
      if (seed.chat.busy) throw new Error("Espera a que termine la respuesta.")
      if (!seed.proposal || seed.proposal.rev !== rev) throw new Error("La propuesta cambió. Actualiza el chat antes de aplicar.")
      if (seed.proposal.status !== "draft") throw new Error(seed.proposal.status === "stale" ? "El PR cambió. Pide una nueva propuesta antes de aplicar." : "Esta propuesta ya no se puede aplicar.")
      const runId = id("run", nextId++)
      seed.proposal = { ...seed.proposal, status: "applying", runId }
      emitChat(seed, "chat.apply_started")
      schedule()
      return { runId }
    },
    projects: async () => projects.map((p) => ({ ...p })),
    createProject: async (input) => {
      if (projects.some((p) => p.slug === input.slug)) throw new Error(`Ya existe un proyecto con el slug ${input.slug}`)
      const projectId = id("prj", nextId++)
      const created: ClankerProject = {
        id: projectId,
        slug: input.slug,
        name: input.name,
        kind: "tracker",
        tracker: input.tracker,
        trackerRef: input.trackerRef ?? projectId,
        trackerAccount: input.trackerAccount ?? null,
        defaultFlowId: input.defaultFlowId ?? defaults.defaultFlowId,
        defaultProfileId: input.defaultProfileId ?? defaults.defaultProfileId,
        profileRouting: null,
        repos: input.repos?.map(({ repoId, labels = [] }) => ({ repoId, labels })) ?? [],
        queueFilter: input.queueFilter ?? {},
        conventions: input.conventions ?? {},
        parallel: input.parallel ?? defaults.parallel,
        stackOn: input.stackOn ?? "ci_green",
        maxStackDepth: input.maxStackDepth === undefined ? 0 : input.maxStackDepth,
        maintenancePaused: false,
        stackMode: input.stackMode ?? "remote",
        statusMapping: input.statusMapping ?? {},
        status: "active",
        flowParams: input.flowParams ?? {},
        maxCostUsd: input.maxCostUsd === undefined ? defaults.maxCostUsd : input.maxCostUsd,
      }
      projects.push(created)
      return created
    },
    sendToInbox: async ({ issue: text, repo }) => {
      const key = /([a-z][a-z0-9]*-\d+)/i.exec(text)?.[1]?.toUpperCase()
      if (!key) throw new Error(`"${text}" no es una issue de Linear: pega su key (ENG-123) o su URL.`)
      let inbox = projects.find((p) => p.kind === "inbox")
      if (!inbox) {
        inbox = {
          ...projects[0]!,
          id: id("prj", nextId++),
          slug: "inbox-acme",
          name: "Inbox · acme",
          kind: "inbox",
          trackerRef: "inbox:acme",
          trackerAccount: "acme",
          repos: [],
          queueFilter: { status: ["backlog", "todo", "in_progress", "in_review"] },
          status: "active",
        }
        projects.push(inbox)
      }
      if (repo && !inbox.repos.some((r) => r.repoId === repo)) inbox.repos.push({ repoId: repo, labels: [] })
      const existing = issues.find((i) => i.ref.key === key)
      const movedFrom = existing && existing.projectId !== inbox.id ? existing.projectId : null
      const sent = existing ?? issue(nextId++, inbox.id, key, "Issue mandada al inbox")
      sent.projectId = inbox.id
      if (!existing) issues.push(sent)
      return { project: { ...inbox }, issue: { ...sent }, movedFrom }
    },
    updateProject: async ({ id: projectId, ...patch }) => {
      const project = projectOf(projectId)
      if (!project) throw new Error(`No existe el proyecto ${projectId}`)
      Object.assign(project, patch)
      return { ...project }
    },
    skipIssue: async ({ issueId, skipped: skip }) => void (skip ? skipped.add(issueId) : skipped.delete(issueId)),
    boostIssue: async ({ issueId, boosted: boost }) => {
      const at = boosted.indexOf(issueId)
      if (at >= 0) boosted.splice(at, 1)
      if (boost) boosted.unshift(issueId)
    },
    lanes: async () => lanesNow(),
    setLanes: async (patch) => {
      for (const lane of ["dev", "maintenance"] as const) {
        const capacity = patch[lane]
        if (capacity === undefined) continue
        if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`La capacidad del carril ${lane} debe ser un entero de 1 o más`)
        capacities[lane] = capacity
      }
      return lanesNow()
    },
    projectDefaults: async () => ({ ...defaults }),
    setProjectDefaults: async (patch) => {
      Object.assign(defaults, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)))
      return { ...defaults }
    },
    // El demo no mide planes: Claude va al 86 % y Codex al 12 %, y un perfil es de Codex si su slug lo dice.
    profileChoice: async (projectId) => {
      const project = projectId ? projectOf(projectId) : undefined
      const routing = project?.profileRouting ?? defaults.profileRouting
      const fixed = project ? project.defaultProfileId : defaults.defaultProfileId
      const usage = { "claude-sdk": 86, codex: 12 }
      if (routing === null) return { profile: fixed, source: "fixed", reason: fixed ? `Sin balanceo: el perfil fijo, ${fixed}.` : "Sin balanceo ni perfil fijo.", usage }
      const source = project?.profileRouting ? "project" : "defaults"
      const percent = (slug: string) => (slug.includes("codex") ? usage.codex : usage["claude-sdk"])
      const skipped: string[] = []
      for (const route of routing) {
        if (route.maxUsage === null || percent(route.profile) < route.maxUsage) {
          return { profile: route.profile, source, reason: `${skipped.join("; ")}${skipped.length ? ". " : ""}Va ${route.profile}.`, usage }
        }
        skipped.push(`${route.profile} pasa su tope de ${route.maxUsage} %`)
      }
      const last = routing[routing.length - 1]!.profile
      return { profile: last, source, reason: `${skipped.join("; ")}. Todos pasan su tope: va el último, ${last}.`, usage }
    },
    packs: async () => packsStore.map((p) => ({ ...p })),
    installPack: async (path) => {
      if (path.trim() === "") throw new Error("Falta la carpeta del pack.")
      const installed: PackInfo = { id: "acme", version: 1, origin: "installed", activate: { githubOrgs: ["acme"] } }
      packsStore = [...packsStore.filter((p) => p.id !== installed.id), installed].sort((a, b) => a.id.localeCompare(b.id))
      return { ...installed }
    },
    removePack: async (packId) => {
      const found = packsStore.find((p) => p.id === packId)
      if (!found) throw new Error(`El pack "${packId}" no está instalado.`)
      if (found.origin === "factory") throw new Error(`El pack "${packId}" viene con la app: no se puede quitar.`)
      packsStore = packsStore.filter((p) => p.id !== packId)
    },
    coreInfo: async () => ({ dataDir: "/Users/ana/Library/Application Support/Clanker Yard", linearClientId: "60358f9aaddae2ba3a9c09e1419c2579", githubApp: false, publicUrl: null }),
    // Un core local no tiene dispositivos: la sección de Ajustes solo aparece en modo servidor.
    devices: async () => ({ devices: [], pending: [] }),
    approvePairing: async (code) => {
      throw new Error(`El core de ejemplo no está en modo servidor: no hay una solicitud ${code}.`)
    },
    revokeDevice: async (id) => {
      throw new Error(`No hay un dispositivo ${id}.`)
    },
    worktrees: async () => worktreesStore.map((w) => ({ ...w })),
    removeWorktrees: async (ids) =>
      ids.map((id) => {
        const found = worktreesStore.find((w) => w.id === id)
        if (!found) return { id, outcome: "missing" as const, reason: null }
        if (found.blocked !== null) return { id, outcome: "kept" as const, reason: found.blocked }
        worktreesStore = worktreesStore.filter((w) => w.id !== id)
        return { id, outcome: "removed" as const, reason: null }
      }),
    breakers: async () => breakers.map((b) => ({ ...b })),
    retryBreaker: async (scope) => {
      const at = breakers.findIndex((b) => b.scope === scope)
      if (at !== -1) breakers.splice(at, 1)
      return null
    },
    startReview: async ({ repo, account, number }) => {
      if (repo !== "octocat/demo" || account !== "octocat" || number !== 42) throw new Error("La solicitud de review ya no está vigente.")
      manualReviewStarted = true
      return id("run", number)
    },
    setReviewDelay: async ({ minutes }) => { reviewDelay = minutes; return null },
    setReviewEnabled: async ({ repoId, enabled }) => {
      const remote = repoRows.find(r => r.repo.id === repoId)?.repo.remote
      if (!remote) throw new Error("El repositorio no tiene remoto de GitHub.")
      if (enabled) enabledReviewRepos.add(remote)
      else enabledReviewRepos.delete(remote)
      return null
    },
    reviewInbox: async () => ({ connected: true, checkedAt: now, delayMinutes: reviewDelay, enabledRepos: [...enabledReviewRepos], rows: [
      { title: "Corregir el filtro de fechas", number: 42, review: "requested" as const, run: manualReviewStarted ? "running" as const : null },
      { title: "Validar la fecha de cierre", number: 24, review: "draft" as const, run: "done" as const },
      { title: "Agregar el historial de cambios", number: 19, review: "requested" as const, run: "running" as const },
      { title: "Actualizar los filtros de búsqueda", number: 16, review: "published" as const, run: null },
    ].map(row => ({ ...row, isDraft: row.number === 19, account: "octocat", repo: "octocat/demo", scheduled: false, dueAt: null,
      runId: row.run ? id("run", row.number) : null, outcome: null, url: `https://github.com/octocat/demo/pull/${row.number}` })) }),
    openPrs: async () => prs.map((p) => ({ ...p })),
    refreshPrs: async () => {},
    setPrHold: async ({ ref, hold }) => {
      const found = prOf(ref)
      // Como el core: el hold apaga la oferta y el merge automático.
      found.state = { ...found.state!, hold, merge: { ...found.state!.merge, offer: hold ? false : found.state!.merge.ready, auto: false } }
    },
    mergePr: async (ref) => {
      const found = prOf(ref)
      if (!found.state!.merge.ready || found.state!.hold) throw new Error(`${found.state!.key} no está listo para mergear`)
      found.state = { ...found.state!, merge: { ...found.state!.merge, queue: "queued" } }
    },
    requestPrReview: async (ref) => void prOf(ref),
    rebasePr: async (ref) => void prOf(ref),
    publishLocalPr: async (id) => {
      if (!prs.some((p) => p.id === id && p.local)) throw new Error(`${id} no es un PR local`)
    },
    prsByIds: async (ids) => prs.filter((p) => ids.includes(p.id)).map((p) => ({ ...p })),
    prDetail: async (id) => {
      const pr = openPrsOf(prs).find((p) => p.id === id)
      if (!pr) throw new Error(`No existe el PR ${id}`)
      return seedPrDetail(pr, now)
    },
    prCommitDiff: async ({ id, sha, head, base }) => {
      const pr = openPrsOf(prs).find((p) => p.id === id)
      if (!pr) throw new Error(`No existe el PR ${id}`)
      const detail = seedPrDetail(pr, now)
      if (detail.head !== head || detail.baseSha !== base) throw new Error("El PR cambió: actualiza el detalle y vuelve a abrir el commit.")
      return seedCommitDiff(detail, sha)
    },
    // Solo el primer proyecto tiene corridas cerradas de ejemplo; el otro trae su Resumen vacío.
    projectMetrics: async (projectId, range) =>
      aggregate(projectId === projects[0]!.id ? seedClosedRuns(issues.slice(0, 4).map((i) => i.id)) : [], range, now),
    issue: async (id) => {
      const found = issues.find((i) => i.id === id)
      if (!found) throw new Error("La issue ya no está en el proyecto")
      return found
    },
    issuePrs: async (issueId) => prs.filter((p) => p.issueId === issueId),
    issues: async (projectId) => issues.filter((i) => i.projectId === projectId),
    // Sin bloqueos en los datos de ejemplo: la cola son las issues en todo que ninguna corrida tomó; las saltadas salen bloqueadas.
    queue: async (projectId) => {
      const entries = issues
        .filter((i) => i.projectId === projectId && i.status === "todo" && !runs.some((r) => r.subject.id === i.id))
        .map((issue): QueueEntry =>
          skipped.has(issue.id)
            ? { issue, state: "blocked", skipped: true, reason: "saltada a mano: el usuario pidió que el Scheduler no la lance (projects.skipIssue)" }
            : { issue, state: "ready", reason: "lista sobre la branch por defecto", base: { kind: "default" }, dependsOn: [] },
        )
      const rank = (e: QueueEntry) => (e.state === "blocked" ? 1 : 0) * 1000 + (boosted.includes(e.issue.id) ? boosted.indexOf(e.issue.id) : 500)
      return entries.sort((a, b) => rank(a) - rank(b))
    },
    runs: async (filter = {}) =>
      runs
        .filter((r) => (!filter.projectId || r.projectId === filter.projectId) && (!filter.status || filter.status.includes(r.status)))
        // `Run` descarta los pasos, que solo trae `run`.
        .map((r) => Run.parse(r)),
    run: async (runId) => detailOf(runId),
    step: async (stepId) => seedOf(stepId).detail,
    transcript: async (sessionId, cursor) => {
      for (const r of runs) {
        for (const st of r.steps) {
          const entries = seedOf(st.id).transcripts.get(sessionId)
          if (entries) return transcriptPage(entries, cursor)
        }
      }
      throw new Error(`No existe la sesión ${sessionId}`)
    },
    artifact: async (hash) => {
      for (const r of runs) {
        for (const st of r.steps) {
          const text = seedOf(st.id).artifacts.get(hash)
          if (text !== undefined) return text
        }
      }
      throw new Error(`No existe el artefacto ${hash}`)
    },
    startRun: async ({ projectId, issueId }) => {
      const project = projectOf(projectId)
      if (!project) throw new Error(`No existe el proyecto ${projectId}`)
      if (project.status !== "active") throw new Error(`El proyecto ${project.name} no está activo`)
      const index = issues.findIndex((i) => i.id === issueId)
      if (index < 0) throw new Error(`No existe la issue ${issueId}`)
      const started = run(nextId++, index + 1, "running", 0, [step(nextId++, "ws", "running", ran(0))])
      runs.unshift(started)
      return started
    },
    pauseRun: async (runId, opts) => {
      const found = detailOf(runId)
      if (found.status !== "running" && found.status !== "paused") throw new Error(`La corrida está ${found.status}: solo se pausa una corrida que corre.`)
      return update(runId, (r) => ({
        status: "paused",
        steps: opts?.now ? r.steps.map((st) => (st.status === "running" || st.status === "leased" ? { ...st, status: "pending", error: "La corrida se pausó con este paso en curso; se retoma." } : st)) : r.steps,
      }))
    },
    resumeRun: async (runId) => {
      const found = detailOf(runId)
      if (found.status !== "paused" && found.status !== "running") throw new Error(`La corrida está ${found.status}: solo se retoma una pausada.`)
      return update(runId, () => ({ status: "running" }))
    },
    cancelRun: async (runId) => update(runId, (r) => (r.endedAt === null ? { status: "canceled", endedAt: Date.now(), steps: cancelOpen(r.steps) } : {})),
    interruptRun: async (runId) => {
      const found = detailOf(runId)
      if (found.status !== "running" && found.status !== "paused") throw new Error(`La corrida está ${found.status}: solo se interrumpe una corrida que corre.`)
      return update(runId, (r) => ({ status: "paused", steps: r.steps.map((st) => (st.status === "running" ? { ...st, status: "pending", error: "La corrida se pausó con este paso en curso; se retoma." } : st)) }))
    },
    retryStep: async (stepId) => {
      const { run: owner, step: target } = ownerOf(stepId)
      return update(owner.id, (r) => ({
        status: r.status === "parked" ? "running" : r.status,
        parkReason: null,
        steps: [...cancelOpen(r.steps), step(nextId++, target.nodeId, "pending", { visit: Math.max(...r.steps.filter((st) => st.nodeId === target.nodeId).map((st) => st.visit)) + 1, round: target.round })],
      }))
    },
    steerStep: async ({ stepId, message }) => {
      const { run: owner, step: target } = ownerOf(stepId)
      if (!message.trim()) throw new Error("El mensaje para el agente está vacío.")
      if (target.status === "done") throw new Error(`El paso "${target.nodeId}" está done: un mensaje solo llega a un agente en curso, pendiente o que falló.`)
      return owner
    },
    forceOutcome: async ({ stepId, outcome }) => {
      const { run: owner, step: target } = ownerOf(stepId)
      return update(owner.id, (r) => ({ steps: r.steps.map((st) => (st.id === target.id ? { ...st, status: "done", outcome, error: null } : st)) }))
    },
    pauseProject: async (projectId) => setProjectStatus(projectId, "paused"),
    resumeProject: async (projectId) => setProjectStatus(projectId, "active"),
    events: async (after, signal) => ({
      [Symbol.asyncIterator]() {
        let closed = signal.aborted
        const queue = history.filter((event) => event.seq > after)
        let waiting: ((value: IteratorResult<Event>) => void) | undefined
        const notify = (event: Event) => {
          if (event.seq <= after) return
          if (waiting) {
            const resolve = waiting
            waiting = undefined
            resolve({ done: false, value: snapshot(event) })
          } else queue.push(event)
        }
        const close = () => {
          closed = true
          subscribers.delete(notify)
          signal.removeEventListener("abort", close)
          waiting?.({ done: true, value: undefined })
          waiting = undefined
          queue.length = 0
          if (!subscribers.size) for (const chatId of timers.keys()) stopTimer(chatId)
        }
        if (!closed) {
          subscribers.add(notify)
          signal.addEventListener("abort", close, { once: true })
          schedule()
        }
        return {
          next: async (): Promise<IteratorResult<Event>> => {
            if (closed) return { done: true, value: undefined }
            const event = queue.shift()
            if (event) return { done: false, value: snapshot(event) }
            return new Promise((resolve) => { waiting = resolve })
          },
          return: async (): Promise<IteratorResult<Event>> => {
            close()
            return { done: true, value: undefined }
          },
        }
      },
    }),
    latestEventSeq: async () => 0,
    decisions: async (filter = {}) =>
      decisions
        .filter((d) => (!filter.projectId || d.projectId === filter.projectId) && (!filter.runId || d.runId === filter.runId) && (!filter.status || filter.status.includes(d.status)) && (!filter.kind || filter.kind.includes(d.kind)))
        .toSorted((a, b) => b.createdAt - a.createdAt)
        .map((d) => ({ ...d })),
    resolveDecision: async ({ id: decisionId, option }) => {
      const found = decisions.find((d) => d.id === decisionId)
      if (!found) throw new Error(`No existe la decisión ${decisionId}`)
      if (found.status !== "pending") throw new Error(`La decisión ${decisionId} ya está ${found.status}: no hay nada que resolver.`)
      if (found.options.length && (found.kind === "gate" || found.kind === "needs_human") && !found.options.includes(option)) throw new Error(`"${option}" no es una opción de la decisión ${decisionId}.`)
      Object.assign(found, { status: "answered", resolution: { option }, resolvedBy: "ui", resolvedAt: Date.now() })
      const parked = runs.find((r) => r.id === found.runId && r.status === "parked")
      if (parked && (found.kind === "gate" || found.kind === "needs_human")) Object.assign(parked, option === "cancel" ? { status: "canceled", parkReason: null } : { status: "running", parkReason: null })
      return { ...found }
    },
    learnings: async () => learnings.toSorted((a, b) => (a.id < b.id ? 1 : -1)).map((l) => ({ ...l })),
    proposeLearning: async ({ projectId, repoId, text, roles = [], tags = [] }: NewLearning) => {
      const clean = text.trim()
      const same = learnings.find((l) => l.text === clean && l.projectId === (projectId ?? null) && l.repoId === (repoId ?? null))
      if (same) return { ...same }
      const created = learning(learnings.length + 1, { text: clean, status: "proposed", source: "human", projectId: projectId ?? null, repoId: repoId ?? null, roles, tags, createdAt: Date.now() })
      learnings.push(created)
      return { ...created }
    },
    approveLearning: async (learningId) => {
      const found = needLearning(learningId)
      found.status = "approved"
      return { ...found }
    },
    rejectLearning: async (learningId) => {
      const found = needLearning(learningId)
      if (found.status === "proposed") found.status = "rejected"
      else if (found.status === "approved") found.status = "archived"
      return { ...found }
    },
    updateLearning: async ({ id: learningId, ...changes }: LearningPatch) => {
      const found = needLearning(learningId)
      if (changes.text && learnings.some((l) => l.id !== found.id && l.text === changes.text && l.projectId === found.projectId && l.repoId === found.repoId)) throw new Error("Ya existe ese texto en el mismo alcance.")
      Object.assign(found, changes)
      return { ...found }
    },
    // Un veredicto de ejemplo: los de un agente que no nombran un comando o una regla concreta no pasan.
    screenLearnings: async () =>
      learnings
        .filter((l) => l.status === "proposed" && l.source === "agent")
        .map((l) => (/`/.test(l.text) ? { id: l.id, keep: true, reason: "Nombra un comando o una regla concreta." } : { id: l.id, keep: false, reason: "No cambia lo que haría un agente en otra issue." })),
    archiveLearnings: async (ids) =>
      ids.map((learningId) => {
        const found = needLearning(learningId)
        if (found.status === "proposed") found.status = "archived"
        return { ...found }
      }),
    connections: async () => connections.map((c) => ({ ...c })),
    githubPatForm: async () => ({
      url: "https://github.com/settings/tokens/new?description=Clanker%20Yard&scopes=repo",
      scopes: ["repo"],
    }),
    setGithubPat: async (token) => {
      if (token.startsWith("bad")) throw new Error("GitHub rechazó el token: es inválido, está vencido o fue revocado. Crea uno nuevo y vuelve a pegarlo.")
      return connect({ provider: "github", account: "octocat", scopes: ["repo"], status: "active", expiresAt: now + 90 * day, expiresSoon: false, auth: "pat" })
    },
    // No hay GitHub: la cuenta queda conectada de una vez, como si el usuario ya hubiera aprobado.
    startGithubDeviceFlow: async () => {
      connect({ provider: "github", account: "octocat", scopes: [], status: "active", expiresAt: now + 183 * day, expiresSoon: false, auth: "app" })
      return { userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device", expiresIn: 900 }
    },
    githubInstallations: async () => ({ count: 1 }),
    // No hay navegador ni redirect: la cuenta queda conectada de una vez.
    linearAuth: async () => {
      connect({ provider: "linear", account: "clanker-yard", scopes: ["read", "write"], status: "active", expiresAt: now + 30 * day, expiresSoon: false })
      return "https://linear.app/oauth/authorize?client_id=memory"
    },
    testClaude: async (mode = "subscription") => {
      const status: ClaudeStatus = {
        mode,
        state: "ready",
        version: "2.1.325",
        ...(mode === "subscription" && { plan: "max", usage: { fiveHour: { utilization: 0.15, resetsAt: now + 2 * 3_600_000 }, sevenDay: { utilization: 0.42, resetsAt: now + 3 * day } } }),
      }
      connect({ provider: "claude", account: mode, scopes: [], status: "active" })
      return status
    },
    setClaudeApiKey: async (key) => {
      if (key.startsWith("bad")) throw new Error("Anthropic rechazó la API key de Claude: revisa que sea válida y esté activa, y guárdala de nuevo.")
      return connect({ provider: "claude", account: "api-key", scopes: [], status: "active" })
    },
    testCodex: async () => {
      codexStatus ??= { state: "ready", version: "0.169.1", plan: "plus", usage: { windows: [{ id: "codex:primary", windowMins: 300, usedPercent: 0, resetsAt: Date.now() + 5 * 3_600_000 }] } }
      connect({ provider: "codex", account: "subscription", scopes: ["plan:plus"], status: "active" })
      return codexStatus
    },
    codexStatus: async () => codexStatus,
    disconnect: async ({ provider, account }) => {
      const at = connections.findIndex((c) => c.provider === provider && c.account === account)
      if (at >= 0) connections.splice(at, 1)
      if (provider === "codex") codexStatus = null
    },
    defs: async (kind, opts) => defsStore.filter((d) => d.kind === kind && (opts?.includeArchived || d.archivedAt === null)).map((d) => ({ ...d })),
    defVersions: async (kind, defId) => {
      const found = needDef(kind, defId)
      const saved = bodies.get(defId) ?? new Map<number, { body: unknown; source: string; createdAt: number }>()
      // Lo que no se editó desde aquí es el seed: sus versiones viejas comparten el contenido de la primera guardada.
      const firstSaved = Math.min(...saved.keys())
      return Array.from({ length: found.currentVersion }, (_, i) => {
        const version = found.currentVersion - i
        const own = saved.get(version)
        const body = (own ?? (version < firstSaved ? saved.get(firstSaved) : undefined))?.body ?? found.body
        return { ...found, version, body, source: own?.source ?? found.source, createdAt: own?.createdAt ?? (saved.get(firstSaved)?.createdAt ?? found.createdAt) - (Number.isFinite(firstSaved) ? firstSaved - version : -i) * 60_000 }
      })
    },
    agentOptions: async () => ({
      runtimes: [
        {
          id: "claude-sdk",
          label: "Claude Code",
          about: "Claude Code con tu suscripción o API key (Conexiones > Claude).",
          available: true,
          models: [
            { id: "haiku", label: "Haiku", about: "El más rápido y barato; para tareas simples y revisiones livianas." },
            { id: "sonnet", label: "Sonnet", about: "Equilibrado: buena calidad a costo medio." },
            { id: "opus", label: "Opus", about: "Más potente y más caro; para el trabajo difícil." },
          ],
          efforts: [
            { id: "low", about: "Responde casi sin pensar: rápido y barato." },
            { id: "medium", about: "Piensa lo justo." },
            { id: "high", about: "Piensa a fondo: el punto de partida habitual." },
          ],
        },
        {
          id: "opencode",
          label: "opencode",
          about: "opencode con los proveedores que tengas conectados (opencode auth login).",
          available: true,
          models: [
            { id: "openai/gpt-6-luna", label: "openai/gpt-6-luna", about: "Recomendado: el más liviano de los nuevos de OpenAI, para tareas simples y revisiones." },
            { id: "openai/gpt-6.1-terra", label: "openai/gpt-6.1-terra", about: "Recomendado: equilibrado, el punto de partida." },
            { id: "openai/gpt-6.1-sol", label: "openai/gpt-6.1-sol", about: "Recomendado: el más potente de los nuevos de OpenAI, para el trabajo difícil." },
            { id: "opencode/big-pickle", label: "opencode/big-pickle", about: "De opencode, conectado en opencode." },
          ],
          defaultModel: "openai/gpt-6.1-terra",
          efforts: [
            { id: "low", about: "Va como variante del modelo (--variant)." },
            { id: "high", about: "Va como variante del modelo (--variant)." },
          ],
        },
      ],
    }),
    updateDef: async ({ kind, id: defId, body, dryRun }) => {
      const found = writableDef(kind, defId)
      const { parsed, errors } = checkBody(kind, found.slug, body)
      if (errors.length > 0) {
        if (!dryRun) throw new Error(`No se guardó ${kind} "${found.slug}":\n` + errors.map((e) => `  ${e.path || "(raíz)"}: ${e.message}`).join("\n"))
        return { dryRun, errors, warnings: [], changed: false, diff: [], def: null }
      }
      const diff = diffLeaves(found.body, parsed)
      if (dryRun) return { dryRun, errors, warnings: [], changed: diff.length > 0, diff, def: null }
      if (diff.length === 0) return { dryRun, errors, warnings: [], changed: false, diff, def: { ...found } }
      const saved = bodies.get(defId) ?? new Map()
      saved.set(found.currentVersion, { body: found.body, source: found.source, createdAt: found.createdAt })
      found.currentVersion += 1
      found.version = found.currentVersion
      found.body = parsed
      found.source = "ui"
      found.createdAt = Date.now()
      saved.set(found.currentVersion, { body: parsed, source: "ui", createdAt: found.createdAt })
      bodies.set(defId, saved)
      return { dryRun, errors, warnings: [], changed: true, diff, def: { ...found } }
    },
    createDef: async ({ kind, slug, body }) => {
      if (defsStore.some((d) => d.kind === kind && d.slug === slug && d.scope === "user")) throw new Error(`Ya existe ${kind} "${slug}" (user): archívalo o elige otro slug.`)
      const created = def(kind, slug, body, { scope: "user", source: "ui", createdAt: Date.now() })
      defsStore.push(created)
      return { ...created }
    },
    archiveDef: async ({ kind, id: defId }) => {
      const found = writableDef(kind, defId)
      found.archivedAt ??= Date.now()
      return { ...found }
    },
    restoreDef: async ({ kind, id: defId }) => {
      const found = writableDef(kind, defId)
      found.archivedAt = null
      return { ...found }
    },
    trackerProjects: async (tracker) => {
      if (tracker !== "linear") throw new Error(`Clanker Yard no sabe listar los proyectos de ${tracker}: escribe el id del proyecto a mano.`)
      const linear = connections.filter((c) => c.provider === "linear")
      if (linear.length === 0) throw new Error("Linear no está conectado: conéctalo en Conexiones para elegir un proyecto.")
      return linear.flatMap((c) => TRACKER_PROJECTS.map((p) => ({ ...p, account: c.account })))
    },
    repos: async () => repoRows.map((r) => ({ ...r })),
    testRecipe: async (repoId) => {
      const row = repoRows.find((r) => r.repo.id === repoId)
      if (!row) throw new Error(`No existe el repo ${repoId}`)
      if (row.recipe.status !== "found") throw new Error(`${row.repo.name} no tiene una receta válida: no hay nada que probar.`)
      row.lastTest = { ok: true, at: Date.now() }
      return { ok: true, steps: [{ phase: "setup.worktree", name: "pnpm install", ok: true, exitCode: 0, extract: "Done in 4.2s" }] }
    },
    exportDefToRepo: async ({ kind, id: defId, repoId }) => {
      const found = needDef(kind, defId)
      if (found.scope !== "user") throw new Error(`El ${kind} "${found.slug}" no es tuyo: solo se exporta lo tuyo. Duplícalo para tener uno propio.`)
      const row = repoRows.find((r) => r.repo.id === repoId)
      if (!row?.repo.remote) throw new Error("Ese repo no tiene remoto de GitHub con una cuenta conectada: conecta GitHub en Conexiones.")
      const dir = { flow: "flows", role: "roles", profile: "profiles" }[kind]
      return { url: `https://github.com/${row.repo.remote}/pull/42`, number: 42, branch: `clanker/export-${kind}-${found.slug}-abc1234`, path: `.clanker/${dir}/${found.slug}.${kind === "role" ? "md" : "json"}` }
    },
    syncRepoConfig: async () => ({ loaded: 0, archived: 0, errors: [] }),
    exportProjectConfig: async (projectId) => {
      const project = projectOf(projectId)
      if (!project) throw new Error(`No existe el proyecto ${projectId}`)
      const { name, tracker, trackerRef, trackerAccount, defaultFlowId, defaultProfileId, queueFilter, conventions, parallel, stackOn, stackMode, maxStackDepth, statusMapping, flowParams, maxCostUsd, repos } = project
      return { clankerProjectConfig: 1, name, tracker, trackerRef, trackerAccount, defaultFlowId, defaultProfileId, queueFilter, conventions, parallel, stackOn, stackMode, maxStackDepth, statusMapping, flowParams, maxCostUsd, repos: repos.flatMap(({ repoId, labels }) => repoRows.filter((r) => r.repo.id === repoId).map((r) => ({ name: r.repo.name, remote: r.repo.remote, labels }))) }
    },
    importProjectConfig: async ({ projectId, config, dryRun }) => {
      const project = projectOf(projectId)
      if (!project) throw new Error(`No existe el proyecto ${projectId}`)
      const parsed = ProjectConfig.safeParse(config)
      if (!parsed.success) {
        const errors = parsed.error.issues.map(({ path, message }) => ({ path: path.map(String).join("."), message }))
        if (!dryRun) throw new Error(`No se importó la configuración:\n${errors.map((e) => `  ${e.path || "(raíz)"}: ${e.message}`).join("\n")}`)
        return { applied: false, errors, unmapped: [], changes: [] }
      }
      const { repos, defaultFlowId, defaultProfileId, queueFilter, conventions, parallel, stackOn, stackMode, statusMapping, flowParams, maxCostUsd } = parsed.data
      const settings = { defaultFlowId, defaultProfileId, queueFilter, conventions, parallel, stackOn, stackMode: stackMode ?? project.stackMode, ...(parsed.data.maxStackDepth !== undefined && { maxStackDepth: parsed.data.maxStackDepth }), statusMapping, flowParams, maxCostUsd }
      const unmapped: DefIssue[] = []
      const mapped = repos.flatMap(({ remote, name, labels }, i) => {
        const row = repoRows.find((r) => (remote === null ? r.repo.name === name : r.repo.remote === remote))
        if (row) return [{ repoId: row.repo.id, labels }]
        unmapped.push({ path: `repos.${i}`, message: `${remote ?? name} no está registrado en esta máquina: regístralo en Conexiones y vuelve a importar.` })
        return []
      })
      const patch = { ...settings, ...(mapped.length > 0 || repos.length === 0 ? { repos: mapped } : {}) }
      const named = (r: ClankerProject["repos"]) => r.map(({ repoId, labels }) => ({ repo: repoRows.find((x) => x.repo.id === repoId)?.repo.name ?? repoId, labels }))
      const view = (p: Pick<ClankerProject, "repos"> & Record<string, unknown>) => ({ ...p, repos: named(p.repos) })
      const changes = diffLeaves(view(project), view({ ...project, ...patch }))
      if (!dryRun) Object.assign(project, patch)
      return { applied: !dryRun && changes.length > 0, errors: [], unmapped, changes }
    },
    addRepo: async (path) => {
      if (repoRows.some((r) => r.repo.path === path)) throw new Error(`${path} ya está registrado.`)
      const name = path.split("/").filter(Boolean).pop() ?? path
      const repo: Repo = { id: id("repo", repoRows.length + 1), name, path, remote: null, defaultBranch: "main", mergeStrategy: null }
      repoRows.push({ repo, recipe: { status: "missing" }, lastTest: null })
      return repo
    },
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Las hojas que cambian entre dos bodies, como el diff del core; un arreglo se compara entero. */
function diffLeaves(before: unknown, after: unknown, path = ""): DefChange[] {
  if (isRecord(before) && isRecord(after)) return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap((key) => diffLeaves(before[key], after[key], path === "" ? key : `${path}.${key}`))
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, before, after }]
}
