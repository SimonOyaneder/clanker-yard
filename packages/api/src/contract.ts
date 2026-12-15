import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { Device, PairingCode, PendingPairing } from "./devices";
import { ClaudeMode, ClaudeStatus, CodexStatus, Connection, ConnectionProvider, GitHubDeviceFlow, GitHubInstallations, GitHubPatForm } from "./connections";
import {
  ArtifactHash,
  ArtifactKind,
  ChatId,
  DecisionId,
  DeviceId,
  Event,
  EventFilter,
  IssueId,
  LearningId,
  ProjectId,
  RepoId,
  RunId,
  StepRunId,
  WorkspaceId,
} from "./domain";
import { Decision, DecisionFilter } from "./decisions";
import { AgentOptions, AgentRuntimeId, Effort } from "./agents";
import { ChatMessage, ChatProposal, ChatRef, PrChat } from "./chats";
import { DEF_WRITE_KINDS, DefArchive, DefCreate, DefExported, DefExportToRepo, DefFilter, DefRecord, DefRef, DefUpdate, DefWrite } from "./defs";
import { Learning, LearningFilter, LearningPatch, LearningVerdict, NewLearning } from "./learnings";
import { LegacyImportInput, LegacyImportResult } from "./import";
import { DayMetrics, DayMetricsFilter, IssueMetrics, MetricsFilter, ModelMetrics, ProjectSummary, ProjectSummaryFilter, RoleMetrics, StepMetrics } from "./metrics";
import { PackInfo } from "./pack";
import { ClankerProject, InboxedIssue, NewProject, ProfileChoice, ProjectConfig, ProjectDefaults, ProjectDefaultsPatch, ProjectImportResult, ProjectUpdate, ToInbox } from "./projects";
import { CachedPr, LocalCommitDiff, LocalPrDetail, LocalPrFile, LocalPrId, LocalPrMetadata, LocalPrPatch, LocalPrUpdate, PrCommitDiff, PrDetail, PrFilter, PrRef, PrState, RepublishInput, RepublishProgress, ReviewInboxRow } from "./prs";
import { QueueEntry } from "./queue";
import type { ContractMeta } from "./mcp";
import { DetectedRepo, NewRepo, RecipeTestResult, Repo, RepoConfigSync, RepoOverview, Worktree, WorktreeRemoval } from "./repos";
import { Breaker, Lanes, LanesPatch, Run, RunDetail, RunFilter, StartRun, StepDetail, TranscriptPage, TranscriptQuery } from "./runs";
import { CachedIssue, IssueFilter, NewLocalIssue, TrackerId, TrackerProject } from "./tracker";

/**
 * Versión mayor de la API. Sube cuando el contrato cambia de forma incompatible; el core la
 * informa en `system.health` y la app, si difiere de la suya, relanza el core (`d-data`, "Handshake").
 */
export const API_MAJOR = 4;

const base = oc.$meta<ContractMeta>({});

/**
 * Anotaciones de las acciones del MCP. `destructiveHint` va siempre explícito: un cliente lo da por
 * verdadero si falta, y pediría confirmación hasta para pausar.
 */
const SAFE = { destructiveHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const READ_EXTERNAL = { ...READ_ONLY, openWorldHint: true } as const;
const SAFE_EXTERNAL = { ...SAFE, openWorldHint: true } as const;
const SAFE_IDEMPOTENT = { ...SAFE, idempotentHint: true } as const;
const DESTRUCTIVE = { destructiveHint: true, openWorldHint: false } as const;
const DESTRUCTIVE_IDEMPOTENT = { ...DESTRUCTIVE, idempotentHint: true } as const;

/** Los kinds de `defs` que `list` y `get` sirven: los que ya tienen esquema (`context` no). */
const DEF_MCP_KINDS = ["flow", "role", "profile", "recipe", "pack"] as const;

const system = {
  /** Handshake de versión: la app lo compara con su `apiMajor` para decidir si relanza el core. */
  health: base.output(
    z.object({
      coreVersion: z.string(),
      apiMajor: z.int().nonnegative(),
      schemaVersion: z.int().nonnegative(),
      bootId: z.string(),
      activeRuns: z.int().nonnegative(),
      /** La request trajo la llave de la app y el core la reconoce: quien llama puede declararse `ui`. */
      uiKey: z.boolean(),
    }),
  ),
  /** Datos del proceso del core; `health` solo lleva lo que necesita el handshake. */
  info: base.meta({
    mcp: {
      action: "core_info",
      description: "Lee los datos del proceso del core: PID, hora de arranque, carpeta de datos, plataforma y configuración pública de las apps de Linear y GitHub.",
      annotations: READ_ONLY,
    },
  }).output(
    z.object({
      pid: z.int().positive(),
      /** ms epoch */
      startedAt: z.int().nonnegative(),
      dataDir: z.string(),
      platform: z.enum(["darwin", "linux", "win32"]),
      /** El client_id de la OAuth app de Linear que usa este core: el incluido, o el de `config.json` o el entorno. */
      linearClientId: z.string(),
      /** Hay client_id de la GitHub App (`config.json` o el entorno): sin él, GitHub solo se conecta pegando un token. */
      githubApp: z.boolean(),
      /** La URL pública del core en modo servidor (`--public-url`, `docs/server.md`); `null` en un core local. */
      publicUrl: z.string().nullable(),
    }),
  ),
  /** Con `drain` el core no toma pasos nuevos y espera las acciones en curso antes de salir. */
  shutdown: base.meta({
    mcp: {
      action: "shutdown_core",
      description: "Pide apagar el core y detiene el despacho de pasos. Interrumpe los agentes; con `drain: true` da hasta 60 segundos a las acciones en curso para terminar, y con `false` las interrumpe de inmediato. Los pasos interrumpidos quedan pendientes para el próximo arranque.",
      annotations: DESTRUCTIVE,
    },
  }).input(z.object({ drain: z.boolean() })),
  /** La capacidad de cada carril de la máquina y cuánto está en uso. */
  lanes: base.meta({
    mcp: {
      action: "get_lanes",
      description: "Lee la capacidad y el uso actual de los carriles `dev` y `maintenance` de esta máquina.",
      annotations: READ_ONLY,
    },
  }).output(Lanes),
  /**
   * Cambia la capacidad de los carriles presentes (por defecto `maintenance` 2 y `dev` 4, que es el tope
   * global: cada proyecto además tiene su `parallel`). Rige de inmediato: las corridas que esperaban cupo
   * se admiten y el Scheduler reparte lo que quedó libre. Una corrida que ya corre nunca se interrumpe
   * porque baje el tope.
   */
  setLanes: base
    .meta({
      mcp: {
        action: "set_lanes",
        description: "Cambia cuántas corridas caben a la vez en el carril `dev` y en el de `maintenance`; lo que no se pasa no cambia. Rige de inmediato y nunca interrumpe lo que ya corre.",
        annotations: SAFE_IDEMPOTENT,
      },
    })
    .input(LanesPatch)
    .output(Lanes),
  /** Los circuit breakers abiertos ahora, el más antiguo primero: qué está en pausa, por qué y cuándo se vuelve a probar. */
  breakers: base.meta({
    mcp: {
      action: "list_breakers",
      description: "Lista los circuit breakers abiertos: qué ámbito está en pausa (`scope`), por qué y cuándo se vuelve a probar.",
      annotations: READ_ONLY,
    },
  }).output(z.array(Breaker)),
  /**
   * Prueba ya el breaker de `scope`, sin esperar al próximo reintento: si la causa se fue lo cierra y lo pausado
   * sigue. Devuelve el breaker si sigue abierto (con el motivo de esta prueba y su próximo reintento) o `null` si
   * se cerró o ya no estaba abierto.
   */
  retryBreaker: base.meta({
    mcp: {
      action: "retry_breaker",
      description: "Repite ahora la prueba del breaker indicado por `scope`. Puede ejecutar los requisitos de la receta del repo o consultar un proveedor; en Claude puede gastar cuota. Si la causa desaparece, cierra el breaker y el trabajo en pausa puede seguir. Devuelve `null` si ya no está abierto.",
      annotations: { ...DESTRUCTIVE, openWorldHint: true },
    },
  }).input(z.object({ scope: z.string().min(1) })).output(Breaker.nullable()),
};

const events = {
  /** Eventos con `seq > after`, en orden de `seq`. */
  list: base
    .meta({
      mcp: {
        resource: "run_timeline",
        action: "list_events",
        description: "Lista eventos confirmados en orden de `seq`, después de `after`. Usa `filter` para acotar y el último `seq` devuelto para pedir la página siguiente (`limit`: 100 por defecto, máximo 500). No abre un stream.",
        annotations: READ_ONLY,
      },
    })
    .input(
      z.object({
        after: z.int().nonnegative().default(0),
        limit: z.int().min(1).max(500).default(100),
        filter: EventFilter.default({}),
      }),
    )
    .output(z.array(Event)),
  /** El `seq` del último evento confirmado (0 sin eventos): quien no necesita el historial abre `stream` desde ahí. */
  latest: base.meta({
    mcp: {
      action: "latest_event_seq",
      description: "Lee el `seq` del último evento confirmado, o 0 si no hay eventos. Úsalo como `after` en `list_events` para consultar solo los eventos nuevos.",
      annotations: READ_ONLY,
    },
  }).output(z.object({ seq: z.int().nonnegative() })),
  /**
   * Rellena desde `after` (o desde el `Last-Event-ID` del reconectado) y sigue en vivo, sin
   * duplicados. El `id` de cada mensaje SSE es su `seq`.
   */
  stream: base
    .input(
      z.object({
        after: z.int().nonnegative().optional(),
        filter: EventFilter.default({}),
      }),
    )
    .output(eventIterator(Event)),
};

const connections = {
  /** Cuentas conectadas, sin sus tokens. */
  list: base.meta({
    mcp: {
      action: "list_connections",
      description: "Lista las cuentas conectadas y su estado según el core, sin tokens ni pruebas contra los proveedores.",
      annotations: READ_ONLY,
    },
  }).output(z.array(Connection)),
  /**
   * Valida el PAT classic contra GitHub (usuario, scope `repo`, repos visibles y una lectura por permiso) y lo conecta con
   * la cuenta a la que pertenece. Rechaza el token con un mensaje accionable si GitHub lo rechaza, si
   * no ve repos o si le falta un permiso. Sin `meta.mcp`: un token no pasa por el MCP.
   */
  setPat: base.input(z.object({ token: z.string().min(1) })).output(Connection),
  /** El link y los scopes para crear el PAT classic. */
  githubPatForm: base.output(GitHubPatForm),
  /**
   * Inicia el device flow de la GitHub App y devuelve el código que hay que escribir en `verificationUri`
   * (el core no abre nada). Responde en cuanto GitHub entrega el código; el core sigue sondeando el token
   * respetando `interval` y `slow_down`, y al aprobar conecta la cuenta (`auth: "app"`) con un
   * `connection.changed`. Si el usuario no aprueba a tiempo, lo cancela o GitHub rechaza algo, la cuenta no
   * cambia y se emite `connection.login_failed` (`provider`, `reason` y `message`). Un `startDeviceFlow`
   * nuevo cancela el anterior. Falla con `BAD_REQUEST` si el core no tiene el `client_id` de la App
   * (`docs/github-app.md`) o GitHub rechaza el inicio (por ejemplo, device flow sin habilitar). Sin
   * `meta.mcp`: lo hace una persona.
   */
  startDeviceFlow: base.output(GitHubDeviceFlow),
  /**
   * Cuántas instalaciones de la GitHub App ve el token de la cuenta conectada (`GET /user/installations`).
   * Con cero, la cuenta conecta pero los repos salen vacíos: la UI avisa y ofrece instalarla. Falla con
   * `BAD_REQUEST` si GitHub no está conectado con la App.
   */
  githubInstallations: base.meta({
    mcp: {
      action: "github_installations",
      description: "Consulta cuántas instalaciones de la GitHub App ve la cuenta conectada con la App. Con cero, la cuenta no ve repos; si el core conoce la URL de instalación, también la devuelve.",
      annotations: READ_EXTERNAL,
    },
  }).output(GitHubInstallations),
  /**
   * Inicia el login de Linear (OAuth con PKCE) y devuelve el `url` que hay que abrir en el navegador: el
   * core no lo abre. Responde en cuanto el core escucha el redirect; la cuenta aparece al aprobar, con un
   * `connection.changed`. Falla con `BAD_REQUEST` si el
   * puerto del redirect está ocupado. Sin `meta.mcp`: el login lo hace una persona.
   */
  linearAuth: base.output(z.object({ url: z.url() })),
  /**
   * Prueba Claude con una llamada mínima (haiku, un turno, sin herramientas): detecta el `claude`
   * instalado y su versión, el login y el plan, y lee cuánto va usado de la cuota. `mode` por defecto es
   * el activo: la API key si hay una guardada, y si no la suscripción. Un resultado concluyente deja la
   * cuenta `claude` conectada (o `expired` / `revoked`) y emite `connection.changed`. Gasta un poco de
   * cuota, así que la UI la llama al pulsar [Probar], no al pintar. `BAD_REQUEST` si pide `api-key` sin
   * tener una guardada. Sin `meta.mcp`: un agente no debe gastar la cuota de la persona.
   */
  testClaude: base.input(z.object({ mode: ClaudeMode.optional() }).default({})).output(ClaudeStatus),
  testCodex: base.meta({
    mcp: {
      action: "test_codex",
      description: "Prueba el login existente del binario de Codex y consulta el plan y sus límites, sin inferencia ni gasto de tokens del modelo. Actualiza el estado de la conexión y el uso guardado; no inicia un login interactivo.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(z.object({}).default({})).output(CodexStatus),
  /**
   * Lo último que el core sabe de Codex: la última `testCodex` con el uso que trajeron después las corridas
   * (`account/rateLimits/updated`). No lanza nada; `null` si nunca se probó. Cambia con `connection.usage`.
   */
  codexStatus: base.meta({
    mcp: {
      action: "codex_status",
      description: "Lee el último estado y uso de Codex conocidos por el core, sin lanzar Codex ni consultar al proveedor. Devuelve `null` si el core no tiene datos.",
      annotations: READ_ONLY,
    },
  }).output(CodexStatus.nullable()),
  /**
   * Guarda una API key de Anthropic como alternativa a la suscripción (en `Secrets`, nunca en la base) y
   * la deja activa: desde entonces los agentes la usan. Antes la prueba con una llamada mínima y no
   * guarda nada si Anthropic la rechaza (`BAD_REQUEST`). Para volver a la suscripción:
   * `disconnect({ provider: "claude", account: "api-key" })`. Sin `meta.mcp`: un token no pasa por el MCP.
   */
  setClaudeApiKey: base.input(z.object({ key: z.string().min(1) })).output(Connection),
  /** Borra el token y la cuenta; no hace nada si no estaba conectada. Emite `connection.changed`. */
  disconnect: base
    .input(z.object({ provider: ConnectionProvider, account: z.string().min(1) }))
    .output(z.void()),
};

const artifacts = {
  /** El contenido tal cual se guardó. Si no existe ese hash, falla con `NOT_FOUND`. */
  get: base.input(z.object({ hash: ArtifactHash })).output(
    z.object({
      hash: ArtifactHash,
      kind: ArtifactKind,
      mime: z.string(),
      size: z.int().nonnegative(),
      content: z.instanceof(Blob),
    }),
  ),
  /** Las interfaces JSON leen artefactos UTF-8 en páginas, sin transportar el Blob de `get`. */
  text: base.meta({
    mcp: {
      action: "read_artifact",
      description: "Lee un artefacto de texto por hash (parches, reportes y logs). Si `nextOffset` no es null, pásalo como `offset` para seguir. Los offsets están en bytes UTF-8.",
      annotations: READ_ONLY,
    },
  }).input(z.strictObject({
    hash: ArtifactHash,
    offset: z.int().nonnegative().default(0),
    limit: z.int().min(4).max(65_536).default(16_384),
  })).output(z.object({
    hash: ArtifactHash,
    kind: ArtifactKind,
    mime: z.string(),
    size: z.int().nonnegative(),
    text: z.string(),
    nextOffset: z.int().nonnegative().nullable(),
  })),
};

const issues = {
  /**
   * Del caché, no del tracker. Orden: prioridad (urgente primero, sin prioridad al final) y luego la creación. Con
   * `withBody: false` cada `body` va vacío: la descripción es lo más pesado y una lista no la muestra (`get` la trae).
   */
  list: base
    .meta({
      mcp: {
        action: "list_issues",
        description: "Lista issues del caché local, sin consultar al tracker. Filtra por proyecto, estados o labels. Con `withBody: false`, omite las descripciones; usa `get_issue` para leer una en detalle.",
        annotations: READ_ONLY,
      },
    })
    .input(IssueFilter.extend({ projectId: ProjectId.optional(), withBody: z.boolean().default(true) }))
    .output(z.array(CachedIssue)),
  /** Del caché, con sus relaciones. */
  get: base.meta({
    mcp: {
      action: "get_issue",
      description: "Lee una issue por su id interno (`list_issues` lo muestra), con descripción y relaciones. Lee del caché, no del tracker.",
      annotations: READ_ONLY,
    },
  }).input(z.object({ id: IssueId })).output(CachedIssue),
  /**
   * Crea una issue en el tracker local (demos y fixtures) y la deja en el caché. El proyecto debe
   * existir y ser de tracker `local`; si no, falla con `NOT_FOUND` o `BAD_REQUEST`.
   */
  createLocal: base
    .meta({
      mcp: {
        action: "create_local_issue",
        description: "Crea una issue para un proyecto con tracker `local` y la guarda en el caché. No crea issues en Linear ni GitHub.",
        annotations: SAFE,
      },
    })
    .input(NewLocalIssue.extend({ projectId: ProjectId }))
    .output(CachedIssue),
  /**
   * Manda una issue de Linear al inbox de su workspace (un proyecto `kind: "inbox"` que el core crea la primera vez):
   * el Scheduler la lanza con el flujo del inbox cuando haya cupo, sin importar su estado ni su proyecto en Linear.
   * Si ya era de otro proyecto de Yard, pasa al inbox y ese proyecto deja de verla. Mandarla de nuevo no la relanza;
   * para eso, `run_issue`. `BAD_REQUEST` si no se encuentra en los workspaces conectados, si está cerrada, si es de
   * otra persona, si tiene una corrida viva en otro proyecto o si el repo no está registrado.
   */
  toInbox: base
    .meta({
      mcp: {
        action: "send_to_inbox",
        description:
          "Manda una issue de Linear (key `ENG-123` o URL) al inbox de Yard para que se trabaje sin crear un proyecto: corre sola con el flujo del inbox cuando haya cupo, en `repo` si se pasa. Reclama la issue en Linear al lanzarla.",
        // Lee Linear y deja la issue lista para que el Scheduler la reclame (asignada y en progreso).
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
    })
    .input(ToInbox)
    .output(InboxedIssue),
};

const trackers = {
  /**
   * Los proyectos que el tracker tiene para elegir uno al crear un proyecto (`trackerRef` es el `ref.id`), de cada
   * cuenta conectada: la de Linear es un workspace. Con `mine` primero los de la persona. `BAD_REQUEST` si el
   * tracker no tiene adapter en el core, si no hay una cuenta conectada (el mensaje manda a Conexiones) o si el
   * tracker no responde.
   */
  projects: base.meta({
    mcp: {
      action: "list_tracker_projects",
      description: "Consulta los proyectos de los workspaces conectados al tracker (hoy, Linear). Para crear un proyecto de Yard, usa `ref.id` como `trackerRef` y `account` como `trackerAccount`.",
      annotations: READ_EXTERNAL,
    },
  }).input(z.object({ tracker: TrackerId })).output(z.array(TrackerProject)),
};

const projects = {
  list: base.meta({ mcp: { tool: "list", kind: "project" } }).output(z.array(ClankerProject)),
  /** Falla con `NOT_FOUND` si no existe. */
  get: base
    .meta({ mcp: { tool: "get", kind: "project" } })
    .input(z.object({ id: ProjectId }))
    .output(ClankerProject),
  /**
   * Falla con `BAD_REQUEST` si el slug o el par (tracker, trackerRef) ya existen, si el flujo o el
   * perfil por defecto no existen, o si un repo no está registrado (`repos.add`), se repite o comparte
   * un label con otro repo del proyecto.
   */
  create: base.meta({
    mcp: {
      action: "create_project",
      description: "Crea un proyecto activo en Yard; el Scheduler puede empezar a trabajar su cola de inmediato. Con `tracker: \"local\"` no pases `trackerRef` ni `trackerAccount`. Para Linear, busca el proyecto con `list_tracker_projects` y pasa su `trackerRef`.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(NewProject).output(ClankerProject),
  /**
   * Lo que un proyecto nuevo toma si `create` no lo dice: flujo, perfil, corridas en paralelo y tope de gasto. Más el
   * balanceo de perfiles, que rige en vivo sobre los proyectos sin balanceo propio.
   */
  defaults: base.meta({
    mcp: {
      action: "get_project_defaults",
      description: "Lee los valores por defecto de un proyecto nuevo (flujo, perfil, cupo de corridas en paralelo y tope de gasto por corrida) y el balanceo de perfiles global (`profileRouting`).",
      annotations: READ_ONLY,
    },
  }).output(ProjectDefaults),
  /**
   * Cambia los defaults de proyectos nuevos; lo que no se pasa no cambia. Rige en el próximo `create`, sin
   * reiniciar el core, y no toca proyectos existentes, salvo `profileRouting`: rige desde la próxima corrida de cada
   * proyecto sin balanceo propio. `BAD_REQUEST` si el flujo o algún perfil no existen.
   */
  setDefaults: base.meta({
    mcp: {
      action: "set_project_defaults",
      description: "Cambia los valores por defecto de proyectos nuevos. Solo se guardan los campos presentes; los proyectos existentes no cambian, salvo `profileRouting` (el balanceo de perfiles: lista ordenada de `{ profile, maxUsage }`), que rige desde la próxima corrida de cada proyecto sin balanceo propio.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(ProjectDefaultsPatch).output(ProjectDefaults),
  /**
   * Cambia solo los campos presentes, planos junto al `id` (`{ id, name }`, no `{ id, patch: { name } }`); las
   * mismas validaciones que `create`. Un campo que no existe es `BAD_REQUEST`.
   */
  update: base
    .meta({
      mcp: {
        action: "update_project",
        description:
          "Cambia solo los campos presentes de un proyecto, planos junto al `id`. Para archivar usa `archive_project`; para desarchivar sin reanudar el loop, usa `status: \"paused\"`. Un campo que no existe es `BAD_REQUEST`.",
        annotations: SAFE_IDEMPOTENT,
      },
    })
    .input(ProjectUpdate)
    .output(ClankerProject),
  /** Deja de lanzar issues automáticamente; no borra el proyecto ni detiene corridas. */
  archive: base.meta({
    mcp: {
      action: "archive_project",
      description: "Archiva un proyecto por su id: deja de lanzar issues automáticamente, sin detener corridas ni borrar su historial. Se revierte con `update_project` y `status: \"paused\"`.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.strictObject({ id: ProjectId })).output(ClankerProject),
  /**
   * La configuración del proyecto como archivo (`ProjectConfig`): repos por nombre y remoto, filtros, mapeo de estados,
   * flujo y perfil por defecto, parámetros, convenciones y límites. `NOT_FOUND` si no existe.
   */
  exportConfig: base.meta({
    mcp: {
      action: "export_project_config",
      description: "Devuelve la configuración de un proyecto por su id para llevarla a otra máquina, identificando los repos por nombre y remoto, no por id local. No escribe archivos.",
      annotations: READ_ONLY,
    },
  }).input(z.object({ id: ProjectId })).output(ProjectConfig),
  /**
   * Aplica una configuración exportada (`config`, sin validar) a un proyecto existente: valida todo antes de escribir,
   * y con `dryRun` solo devuelve qué cambiaría (`changes`) y qué no se pudo mapear a esta máquina (`unmapped`: un repo
   * no registrado, un flujo o perfil que no existe). Lo no mapeable se omite; los `errors` (formato inválido, repos
   * repetidos, un label en dos repos) impiden escribir: sin `dryRun` son `BAD_REQUEST`. El nombre, el tracker y su
   * proyecto no se importan. `NOT_FOUND` si el proyecto no existe.
   */
  importConfig: base.meta({
    mcp: {
      action: "import_project_config",
      description: "Aplica `config` de `export_project_config` a un proyecto existente, reemplazando sus ajustes sin cambiar el nombre ni el tracker. Usa `dryRun: true` para ver `changes`, `unmapped` y `errors` antes de guardar.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ id: ProjectId, config: z.unknown(), dryRun: z.boolean().default(false) })).output(ProjectImportResult),
  /**
   * Pausa el proyecto: el Scheduler deja de lanzar sus issues. No toca a otros proyectos ni lo que ya corre (sus
   * corridas y el carril de mantenimiento siguen). Emite `project.paused` con el actor. `NOT_FOUND` si no existe;
   * `BAD_REQUEST` si está archivado.
   */
  pause: base
    .meta({
      mcp: {
        action: "pause_loop",
        description: "Pausa el loop de un proyecto: deja de lanzar sus issues, sin tocar lo que ya corre ni a otros proyectos.",
        annotations: SAFE_IDEMPOTENT,
      },
    })
    .input(z.object({ id: ProjectId }))
    .output(ClankerProject),
  /** Lo contrario: el Scheduler vuelve a lanzar sus issues y emite `project.resumed`. Los mismos errores que `pause`. */
  resume: base
    .meta({
      mcp: {
        action: "start_loop",
        description: "Inicia o retoma el loop de un proyecto: vuelve a lanzar sus issues según la cola y sus carriles.",
        annotations: SAFE_IDEMPOTENT,
      },
    })
    .input(z.object({ id: ProjectId }))
    .output(ClankerProject),
  /**
   * Con `skipped: true` (por defecto) el Scheduler no lanza esta issue mientras no se revierta: sigue en la
   * cola como `blocked` con el motivo y emite `issue.skipped`. Con `false` vuelve a la cola (`issue.queued`).
   * `NOT_FOUND` si el proyecto no existe; `BAD_REQUEST` si la issue no es de ese proyecto.
   */
  skipIssue: base.meta({
    mcp: {
      action: "skip_issue",
      description: "Impide que el Scheduler lance una issue del proyecto: queda bloqueada en la cola. Con `skipped: false` vuelve a ser elegible. No cancela una corrida ni modifica la issue en su tracker.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(z.object({ id: ProjectId, issueId: IssueId, skipped: z.boolean().default(true) })),
  /**
   * Con `boosted: true` (por defecto) la issue pasa al principio de la cola: el Scheduler la lanza antes que
   * las demás `ready`, la última subida primero; sigue sujeta a lo que la bloquea. Con `false` vuelve a su
   * lugar. Emite `issue.queued`. Los mismos errores que `skipIssue`.
   */
  boostIssue: base.meta({
    mcp: {
      action: "boost_issue",
      description: "Sube una issue al principio de las elegibles de su proyecto sin saltarse bloqueos. La última subida va primero, incluso al repetir la llamada. Con `boosted: false`, recupera su prioridad normal.",
      annotations: SAFE,
    },
  }).input(z.object({ id: ProjectId, issueId: IssueId, boosted: z.boolean().default(true) })),
  /**
   * La cola del proyecto, calculada por el core a partir del caché de issues, sus corridas y sus PRs:
   * primero las `ready` (en el orden en que se lanzarían), luego `waiting` y `blocked`, cada una con su
   * motivo. `NOT_FOUND` si el proyecto no existe; `BAD_REQUEST` si el core no tiene adapter de su tracker.
   */
  queue: base
    .meta({
      mcp: {
        action: "project_queue",
        description: "La cola de un proyecto: cada issue con su estado (`ready`, `waiting` o `blocked`) y el motivo, en el orden en que el Scheduler la lanzaría.",
        annotations: READ_ONLY,
      },
    })
    .input(z.object({ id: ProjectId }))
    .output(z.array(QueueEntry)),
  /**
   * El perfil con que empezaría ahora una corrida del proyecto según el balanceo (`profileRouting`) y el uso que el
   * core conoce de cada plan; sin `id`, el del balanceo de Ajustes. No lanza nada ni consulta a los proveedores.
   * `NOT_FOUND` si el proyecto no existe.
   */
  profileChoice: base
    .meta({
      mcp: {
        action: "profile_choice",
        description: "Dice qué perfil usaría ahora una corrida nueva de un proyecto según su balanceo de perfiles y el uso conocido de cada plan (Claude, Codex), y por qué. Sin `id`, el balanceo de Ajustes. No consulta a los proveedores.",
        annotations: READ_ONLY,
      },
    })
    .input(z.object({ id: ProjectId.optional() }).default({}))
    .output(ProfileChoice),
  /**
   * Totales, rondas y costo por rol de las corridas cerradas del proyecto, por el instante en que cerraron:
   * `from`, `to` e `imported` acotan como en `metrics.*`. `NOT_FOUND` si no existe.
   */
  summary: base.meta({
    mcp: {
      action: "project_summary",
      description: "Resume las corridas cerradas de un proyecto: conteos, resultados, tiempo, rondas y costo (en millonésimas de USD). Filtra por fecha de cierre (`from` inclusivo y `to` exclusivo, en ms epoch) y por origen (`imported`).",
      annotations: READ_ONLY,
    },
  }).input(ProjectSummaryFilter).output(ProjectSummary),
};

const prs = {
  startReview: base.input(PrRef).output(RunId),
  setReviewDelay: base.input(z.object({ minutes: z.int().min(0).max(10080) })).output(z.null()),
  setReviewEnabled: base.input(z.object({ repoId: RepoId, enabled: z.boolean() })).output(z.null()),
  inbox: base.input(z.object({ refresh: z.boolean().optional() })).output(z.object({ connected: z.boolean(), checkedAt: z.number().nullable(), delayMinutes: z.number().optional(), enabledRepos: z.array(z.string()), rows: z.array(ReviewInboxRow) })),
  /**
   * Lee el PR de GitHub (una query GraphQL de detalle) y lo entrega normalizado con las reglas del pack
   * de la org del repo. `NOT_FOUND` si el repo o el PR no existen o la cuenta no los ve; `BAD_REQUEST`
   * si la cuenta no está conectada.
   */
  get: base.meta({
    mcp: {
      action: "get_pr",
      description: "Consulta en GitHub el estado actual de un PR por `account`, `repo` y `number`, con CI, reviews y reglas de merge del pack. No actualiza el caché de PRs ni despierta corridas.",
      annotations: READ_EXTERNAL,
    },
  }).input(PrRef).output(PrState),
  /**
   * Los PRs que Watch conoce, del caché de `pull_requests` y sin tocar GitHub: los que abrió el sistema
   * y los que descubrió en tu búsqueda de PRs abiertos, además de los locales.
   */
  list: base.meta({
    mcp: {
      action: "list_prs",
      description: "Lista PRs del caché sin contactar a GitHub. Usa `state: \"local\"` para obtener ids, ramas, bases y padres de PRs todavía no publicados.",
      annotations: READ_ONLY,
    },
  }).input(PrFilter.default({})).output(z.array(CachedPr)),
  /**
   * Como `get`, pero además deja el resultado en el caché y, si el estado cambió, avisa a los waits que
   * esperan este PR: sirve para no esperar al polling. Los mismos errores que `get`.
   */
  refresh: base.meta({
    mcp: {
      action: "refresh_pr",
      description: "Relee un PR en GitHub y actualiza su caché si el core ya lo conoce. Un cambio puede despertar corridas o disparar las reacciones automáticas del pack. Para solo consultar el estado, usa `get_pr`.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(PrRef).output(PrState),
  /**
   * Marca o desmarca "no mergear nunca" (`hold`) y devuelve el PR releído: apaga `merge.offer` y `merge.auto`, y
   * `merge` de abajo lo rechaza. `BAD_REQUEST` si el core no conoce el PR (solo los que Watch o `pr.publish`
   * registraron) o la cuenta no está conectada.
   */
  setHold: base.meta({
    mcp: {
      action: "set_pr_hold",
      description: "Marca un PR conocido para impedir su merge desde Yard. Con `hold: false` vuelve a permitir ofertas y merge automático según el pack. Guarda el cambio local y relee el PR en GitHub; no ordena un merge directo.",
      annotations: { ...DESTRUCTIVE_IDEMPOTENT, openWorldHint: true },
    },
  }).input(z.object({ ref: PrRef, hold: z.boolean() })).output(PrState),
  /**
   * Mergea el PR según la estrategia del pack: comenta su comando desde la cuenta del PR y lo devuelve releído
   * (con `merge.queue: "queued"`). Solo lo pide una persona desde la app (`origin: "ui"`). `BAD_REQUEST` si el
   * repo se mergea con el botón de GitHub, si el PR no está `merge.ready` (el mensaje dice qué falta), si tiene
   * `hold` o si ya está en cola.
   */
  merge: base.input(PrRef).output(PrState),
  /**
   * Le pide review al bot del pack (`reviewBot.request`) comentando su comando. `BAD_REQUEST` si el pack de la
   * org no define un bot o el PR ya está mergeado o cerrado.
   */
  requestReview: base.input(PrRef),
  /**
   * Rebasea el PR sobre su base con el flujo del pack que atiende `pr.conflict` (en la plantilla,
   * `rebase-conflicto`, carril de mantenimiento): la corrida aparece en el proyecto que abrió el PR. `BAD_REQUEST`
   * si el PR no lo abrió el sistema, ya se cerró o tiene threads de council (nunca se fuerza su historia).
   */
  rebase: base.input(PrRef),
  /**
   * Publica ya en GitHub un PR local (stacks locales) para pedir review temprano: arranca `promote-local` con la base
   * que tiene hoy (la branch de su padre, así que sale apilado y sigue colgando de él). Publica con tu cuenta sin
   * preguntar, así que solo lo pide una persona desde la app (`origin: "ui"`, `FORBIDDEN` desde el CLI o el MCP).
   * `BAD_REQUEST` si el PR no existe o ya no es local. Devuelve la corrida, que aparece en el proyecto que lo abrió.
   */
  publishLocal: base.input(z.object({ id: z.string().min(1) })).output(z.object({ runId: RunId })),
  detail: base.meta({
    mcp: {
      action: "get_pr_detail",
      description: "Lee el título, cuerpo, puntas, commits, archivos y diff de un PR por su id interno (`list_prs`). Sirve a PRs locales y publicados; si está publicado, consulta GitHub y trae los commits faltantes. `truncated` indica si se recortó el diff.",
      annotations: READ_EXTERNAL,
    },
  }).input(z.object({ id: z.string().min(1) })).output(PrDetail),
  commitDiff: base.meta({
    mcp: {
      action: "get_pr_commit_diff",
      description: "Lee el diff de un commit de un PR por su id interno y SHA. Pasa `head` y `base` (el `baseSha` de `get_pr_detail`) para comprobar que el PR no cambió. En PRs publicados puede consultar GitHub y traer los commits faltantes.",
      annotations: READ_EXTERNAL,
    },
  }).input(z.object({
    id: z.string().min(1),
    sha: z.string().regex(/^[0-9a-f]{7,40}$/),
    head: z.string().regex(/^[0-9a-f]{40}$/),
    base: z.string().regex(/^[0-9a-f]{40}$/),
  })).output(PrCommitDiff),
  localDetail: base.meta({
    mcp: {
      action: "get_local_pr",
      description: "Lee título, descripción, ramas, SHA, commits, archivos y diff de un PR local por su id interno. `truncated` indica si el diff supera el límite; se puede consultar por commit.",
      annotations: READ_ONLY,
    },
  }).input(LocalPrId).output(LocalPrDetail),
  localCommitDiff: base.meta({
    mcp: {
      action: "get_local_pr_commit_diff",
      description: "Lee el diff de un commit de un PR local por id interno y SHA. Rechaza commits ajenos al PR.",
      annotations: READ_ONLY,
    },
  }).input(LocalPrId.extend({ sha: z.string().regex(/^[0-9a-f]{7,40}$/) })).output(LocalCommitDiff),
  updateLocal: base.meta({
    mcp: {
      action: "update_local_pr",
      description: "Edita el título y/o la descripción de un PR local por id interno. Una descripción vacía la borra. No cambia commits ni publica.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(LocalPrUpdate).output(LocalPrMetadata),
  applyLocalPatch: base.meta({
    mcp: {
      action: "apply_local_pr_patch",
      description: "Encola una corrida que agrega un commit a un PR local a partir de un diff unificado. Requiere el SHA `head` de `get_local_pr` y un worktree limpio. No reescribe commits ni hace push. Consulta la corrida por su id.",
      annotations: { destructiveHint: true, openWorldHint: false },
    },
  }).input(LocalPrPatch).output(z.object({ runId: RunId })),
  requestLocalPublish: base.meta({
    mcp: {
      action: "request_local_pr_publish",
      description: "Solicita publicar un PR local por id interno. Devuelve una decisión que una persona debe aprobar en la Bandeja de la app. La solicitud no hace push ni crea un PR en GitHub.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(LocalPrId).output(z.object({ decisionId: DecisionId })),
  /**
   * Rehace los PRs abiertos del sistema con la branch (`eng-1234-slug`), el autor y los commits de las reglas de hoy, en
   * orden de stack (los padres antes que los hijos): el mismo cambio, abierto como PR nuevo ("Reemplaza a #n") y el
   * viejo cerrado. No cambia la implementación: el árbol del PR nuevo es el del viejo o ese PR se aborta. Salta (y
   * lo dice) un PR con una corrida viva, con threads de council o comentarios humanos sin resolver, con base
   * combinada o que ya reemplaza a otro. Un PR que falla no frena a los demás, solo a sus hijos. Con `draftOnly` solo los que están en draft. Con `dryRun` no toca nada ni corre al
   * committer. Lanza las corridas que ya pueden salir y vuelve sin esperarlas; el resto (un hijo cuyo padre aún no
   * publicó su PR nuevo) sale en `republishProgress`, que la CLI consulta hasta que `done`.
   */
  republish: base.input(RepublishInput).output(RepublishProgress),
  /** Avanza la republicación `id`: lanza lo que ya puede salir y devuelve el estado de cada PR. */
  republishProgress: base.input(z.object({ id: z.string().min(1) })).output(RepublishProgress),
};

const chats = {
  get: base.meta({
    mcp: {
      action: "get_pr_chat",
      description: "Abre el chat vigente por id interno del PR y devuelve sus mensajes y última propuesta. Si aún no hay chat, crea uno vacío sin iniciar un turno.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(z.object({ prId: z.string().min(1) })).output(z.object({
    chat: PrChat,
    messages: z.array(ChatMessage),
    proposal: ChatProposal.nullable(),
  })),
  send: base.meta({
    mcp: {
      action: "send_pr_chat_message",
      description: "Envía un mensaje al chat y lanza un turno del agente. El turno usa cuota del proveedor y puede modificar el borrador aislado, pero no aplica la propuesta al PR. Consulta `get_pr_chat` para ver la respuesta y la propuesta.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(z.object({
    chatId: ChatId,
    text: z.string().min(1),
    refs: z.array(ChatRef).max(20).optional(),
    runtime: AgentRuntimeId.optional(),
    model: z.string().min(1).optional(),
    effort: Effort.optional(),
  })).output(PrChat),
  interrupt: base.meta({
    mcp: {
      action: "interrupt_pr_chat",
      description: "Interrumpe el turno en curso del chat sin aplicar su propuesta al PR. Devuelve un error si no hay un turno en curso.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ chatId: ChatId })).output(PrChat),
  reset: base.meta({
    mcp: {
      action: "reset_pr_chat",
      description: "Archiva el chat vigente, elimina su espacio de borrador y abre un chat nuevo para el mismo PR. No modifica el PR. No se puede reiniciar durante un turno o mientras se aplica una propuesta.",
      annotations: DESTRUCTIVE,
    },
  }).input(z.object({ chatId: ChatId })).output(PrChat),
  /** El patch de la propuesta `rev` contra su base, o con `since` solo lo que cambió desde esa propuesta anterior. */
  proposal: base.meta({
    mcp: {
      action: "get_pr_chat_proposal",
      description: "Lee los archivos y el patch de la propuesta `rev` del chat. Por defecto compara con la base de la propuesta; con `since`, compara con esa revisión anterior del mismo chat.",
      annotations: READ_ONLY,
    },
  }).input(z.object({ chatId: ChatId, rev: z.int().positive(), since: z.int().positive().optional() })).output(z.object({
    patch: z.string(),
    files: z.array(LocalPrFile),
  })),
  discard: base.meta({
    mcp: {
      action: "discard_pr_chat_proposal",
      description: "Descarta la propuesta pendiente y reinicia el borrador del chat a la punta conocida del PR, sin tocar el PR. No se puede descartar durante un turno o mientras se aplica una propuesta.",
      annotations: DESTRUCTIVE,
    },
  }).input(z.object({ chatId: ChatId })).output(PrChat),
  apply: base.input(z.object({ chatId: ChatId, rev: z.int().positive() })).output(z.object({ runId: RunId })),
};

const repos = {
  /** Por nombre. */
  list: base.meta({
    mcp: {
      action: "list_repos",
      description: "Lista los repos registrados en este core, por nombre, con sus ids, rutas, ramas por defecto y remotos.",
      annotations: READ_ONLY,
    },
  }).output(z.array(Repo)),
  /**
   * Los repos registrados, por nombre, con el estado de su receta (`invalid` si la carpeta ya no existe) y
   * cómo terminó su última `repos.testRecipe`: lo que muestra Conexiones.
   */
  overview: base.meta({
    mcp: {
      action: "repos_overview",
      description: "Lista los repos registrados con el estado de sus recetas y el resultado de la última prueba de cada uno. No ejecuta las recetas.",
      annotations: READ_ONLY,
    },
  }).output(z.array(RepoOverview)),
  /**
   * Registra el checkout de `path`, que debe ser la raíz de un repo de git: el nombre, la branch por
   * defecto y el remoto de GitHub salen de él. `BAD_REQUEST` si no es la raíz de un repo o ya está
   * registrado.
   */
  add: base.meta({
    mcp: {
      action: "add_repo",
      description: "Registra la raíz de un checkout de Git. Detecta su rama por defecto y su remoto de GitHub, si lo tiene, y carga las defs válidas de `.clanker/`.",
      annotations: SAFE,
    },
  }).input(NewRepo).output(Repo),
  /**
   * Clona el repo `owner/name` de GitHub en la carpeta de datos del core (`repos/<owner>/<name>`) con la cuenta
   * conectada y lo registra como `add`. Es para un core sin checkouts propios, como uno en modo servidor.
   * `BAD_REQUEST` si ya está registrado, la carpeta ya existe, no hay cuenta de GitHub o GitHub rechaza el token.
   */
  clone: base.meta({
    mcp: {
      action: "clone_repo",
      description: "Clona un repo de GitHub (`owner/name`) en la carpeta de datos del core con la cuenta conectada y lo registra como `add_repo`. Lee de GitHub; no publica nada.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(z.object({ remote: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "debe ser owner/name de GitHub") })).output(Repo),
  /**
   * Los repos de git que hay en `folder` (la propia carpeta si es un repo; si no, sus subcarpetas
   * directas), cada uno con su receta: encontrada, falta o inválida. No registra nada.
   */
  detect: base.meta({
    mcp: {
      action: "detect_repos",
      description: "Busca un repositorio Git en `folder` o, si no es un repo, en sus subcarpetas directas. Indica si encontró una receta válida, ausente o inválida. No registra repos ni ejecuta recetas.",
      annotations: READ_ONLY,
    },
  }).input(z.object({ folder: z.string().min(1) })).output(z.array(DetectedRepo)),
  /**
   * Corre la receta de un repo sobre un worktree desechable: `requires`, `setup.worktree`, `setup.guard`
   * y `setup.slot`, con un slot libre del pool de mantenimiento (si la receta define `slots`). La salida va en vivo por los eventos
   * `recipe.test_started`, `recipe.test_output` y `recipe.test_finished` (payload con `repoId`) y la
   * llamada vuelve al terminar. `BAD_REQUEST` si el repo no tiene receta o es inválida, o si ya hay una
   * prueba en curso de ese repo, o si los slots de mantenimiento están ocupados; `NOT_FOUND` si no está registrado.
   */
  testRecipe: base.meta({
    mcp: {
      action: "test_repo_recipe",
      description: "Ejecuta los comandos de requisitos y preparación de la receta en un worktree desechable, con un slot de mantenimiento si hace falta. Los comandos del repo pueden usar servicios externos o modificar el entorno de ese slot. Devuelve el resultado al terminar.",
      annotations: { ...DESTRUCTIVE, openWorldHint: true },
    },
  }).input(z.object({ repoId: RepoId })).output(RecipeTestResult),
  /**
   * Carga `.clanker/flows`, `roles` y `profiles` de la branch por defecto del repo como defs con scope `repo`
   * (lo mismo que el core hace al registrar el repo y cada tanto). Un archivo inválido sale en `errors` y no
   * frena a los demás. `NOT_FOUND` si el repo no está registrado.
   */
  syncConfig: base.meta({
    mcp: {
      action: "sync_repo_config",
      description: "Recarga los flujos, roles y perfiles de `.clanker/` desde la rama por defecto que este core ya tiene. Actualiza las defs válidas, archiva las que se quitaron y devuelve errores por archivo sin hacer fetch ni push.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ repoId: RepoId })).output(RepoConfigSync),
  /**
   * Los worktrees que creó el core, por repo y branch, con el PR de cada branch y si se puede borrar ahora
   * (`blocked`). Mira git en cada uno (cambios sin commitear, commits sin pushear), así que no es instantáneo.
   */
  worktrees: base.meta({
    mcp: {
      action: "list_worktrees",
      description: "Lista los worktrees que creó el core, con su estado, el PR de su rama y, si no se pueden borrar ahora, el motivo (en uso por una corrida, cambios sin commitear o commits sin pushear).",
      annotations: READ_ONLY,
    },
  }).output(z.array(Worktree)),
  /**
   * Borra los worktrees de `ids` aunque su PR siga abierto o nunca haya tenido uno: carpeta, branch local y fila. Se
   * conserva (`kept`, con el motivo) el que una corrida tiene tomado o que perdería trabajo: cambios sin commitear,
   * un rebase a medias o commits que el remoto no tiene. Un id que ya no existe vuelve como `missing`.
   */
  removeWorktrees: base.meta({
    mcp: {
      action: "remove_worktrees",
      description: "Borra los worktrees indicados (carpeta, rama local y registro), aunque su PR siga abierto. Nunca borra uno en uso por una corrida ni uno con cambios sin commitear o commits sin pushear: esos vuelven como `kept` con el motivo.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ ids: z.array(WorkspaceId).min(1).max(500) })).output(z.array(WorktreeRemoval)),
};

const packs = {
  /** Los packs activos, por id: su versión, a quién cubren y si vienen con la app o están instalados. */
  list: base.meta({
    mcp: {
      action: "list_packs",
      description: "Lista los packs activos por id, con su versión, alcance y si vienen con la app o están instalados.",
      annotations: READ_ONLY,
    },
  }).output(z.array(PackInfo)),
  /**
   * Instala el pack de la carpeta `path` (la que tiene su `pack.json`): lo valida entero, lo copia a
   * `<dataDir>/packs/<id>` y lo aplica sin reiniciar el core. Sirve también para actualizarlo. Instalar uno con
   * el mismo id y versión que el activo no crea versiones nuevas. `BAD_REQUEST` si la carpeta no es un pack
   * válido (dice qué archivo y campo fallan) o si ya hay una versión más nueva activa.
   */
  install: base.meta({
    mcp: {
      action: "install_pack",
      description: "Valida, copia y activa un pack desde la carpeta local que contiene su `pack.json`. Puede reemplazar el pack instalado y cambiar las reglas y defs activas sin reiniciar el core.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ path: z.string().min(1) })).output(PackInfo),
  /**
   * Quita el pack instalado `id` (borra su carpeta). Si la app trae uno con ese id vuelve a regir el de la app;
   * si no, sus flujos, roles y contextos se archivan. `BAD_REQUEST` si el pack viene con la app y no está
   * instalado, o no existe.
   */
  remove: base.meta({
    mcp: {
      action: "remove_pack",
      description: "Desinstala un pack por id y borra su copia instalada. Si hay una versión incluida con la app, vuelve a regir; si no, se archivan las defs del pack.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ id: z.string().min(1) })).output(z.void()),
};

const runs = {
  /** De la más reciente a la más antigua. Sin pasos: están en `get`. */
  list: base
    .meta({ mcp: { tool: "list", kind: "run" } })
    .input(RunFilter.default({}))
    .output(z.array(Run)),
  /** Con sus pasos, sus outcomes y el costo. `NOT_FOUND` si no existe. */
  get: base
    .meta({ mcp: { tool: "get", kind: "run" } })
    .input(z.object({ id: RunId }))
    .output(RunDetail),
  /**
   * Lo del panel de un paso que `get` no trae: sus sesiones de agente con el reporte validado, sus
   * artefactos (el brief que recibió y lo que dejó; contenido con `artifacts.get`) y, en una acción,
   * los comandos que corrió con su salida y su código de salida. `NOT_FOUND` si no existe el paso.
   */
  step: base
    .meta({
      mcp: {
        resource: "step_report",
        action: "get_step",
        description: "Lee el detalle de un paso por id (`get` de kind `run` lista los pasos): sesiones y reportes, referencias a artefactos y comandos con su salida y código de salida.",
        annotations: READ_ONLY,
      },
    })
    .input(z.object({ id: StepRunId }))
    .output(StepDetail),
  /**
   * El transcript completo de una sesión de agente, normalizado y paginado por `cursor` (un offset
   * en el archivo, no un número de página: sirve para seguir una sesión que todavía escribe). Una sesión
   * sin transcript (el runtime no lo guarda, o aún no escribió) devuelve una página vacía.
   * `NOT_FOUND` si no existe la sesión.
   */
  transcript: base.meta({
    mcp: {
      action: "get_transcript",
      description: "Lee una página del transcript de una sesión de agente (`get_step` devuelve los ids de sesión). Usa el `next` devuelto como `cursor` para continuar; es un offset, no un número de página.",
      annotations: READ_ONLY,
    },
  }).input(TranscriptQuery).output(TranscriptPage),
  /**
   * Lanza el flujo del proyecto (o `flow`) sobre una issue del proyecto y vuelve sin esperar: el
   * progreso llega por `events.stream` filtrando por el `runId`. Reclama la issue en su tracker
   * (asignada a ti y en progreso) y pasa `repo` y `base` al flujo si los declara: el repo sale de los
   * labels de la issue (ver `ProjectRepo`). Pasa por la cola como el Scheduler, también en un reintento a mano
   * (una issue que ya corrió entra a la cola solo para esto): sale sobre su base (la branch del PR padre o su base
   * combinada) y con sus `dependsOn`, y si la cola no la lanzaría todavía es `BAD_REQUEST` con el motivo.
   * `flowParams` del proyecto pisan la branch por defecto y `params` pisa todo. Es idempotente: si ya
   * hay una corrida viva de ese flujo sobre la issue devuelve esa. `BAD_REQUEST` también si el proyecto no
   * está activo, no hay flujo, faltan params o falta el perfil, o el tracker no puede reclamar la issue;
   * `NOT_FOUND` si el proyecto o la issue no existen.
   */
  start: base
    .meta({
      mcp: {
        action: "run_issue",
        description: "Lanza el flujo del proyecto (o `flow`) sobre una issue y vuelve sin esperar; el avance está en `clanker://run/<id>/timeline`. Reclama la issue en su tracker. Si ya hay una corrida viva de ese flujo sobre ella, devuelve esa.",
        // Reclama la issue en Linear o GitHub: asignada y en progreso.
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
    })
    .input(StartRun)
    .output(RunDetail),
  /**
   * Pausa la corrida y sus hijas que corren: no se despachan pasos nuevos y los agentes en curso terminan lo suyo
   * (con `now`, se interrumpen y su paso vuelve a pending con su sesión lista para retomarse). Sigue ocupando su
   * cupo y su sujeto. Quién lo pidió queda en los eventos `run.status`. `NOT_FOUND` si no existe; `BAD_REQUEST` si no
   * corre (estacionada, terminada...). Pausar una ya pausada con `now` interrumpe a los agentes que sigan.
   */
  pause: base
    .meta({
      mcp: {
        action: "pause_run",
        description: "Pausa una corrida: no se despachan pasos nuevos y los agentes en curso terminan lo suyo (con `now`, se interrumpen y su sesión queda lista para retomarse).",
        annotations: SAFE_IDEMPOTENT,
      },
    })
    .input(z.object({ id: RunId, now: z.boolean().default(false) }))
    .output(RunDetail),
  /** Retoma una corrida pausada; una que ya corre no cambia. `NOT_FOUND` si no existe; `BAD_REQUEST` en cualquier otro estado. */
  resume: base
    .meta({ mcp: { action: "resume_run", description: "Retoma una corrida pausada; una que ya corre no cambia.", annotations: SAFE_IDEMPOTENT } })
    .input(z.object({ id: RunId }))
    .output(RunDetail),
  /**
   * Cancela la corrida y todas sus hijas: sus pasos quedan `canceled`, los agentes se interrumpen (y su proceso
   * cae a los 10 s si no cierra), las acciones reciben el abort de su señal, las decisiones que las estacionaban
   * quedan `superseded` y cada corrida emite `run.finished` con outcome `canceled` y el actor. Una corrida que ya
   * terminó no cambia. `NOT_FOUND` si no existe.
   */
  cancel: base
    .meta({
      mcp: {
        action: "cancel_run",
        description: "Cancela una corrida y sus hijas: los agentes se interrumpen y sus pasos quedan `canceled`. No se puede retomar; el historial se conserva.",
        annotations: DESTRUCTIVE_IDEMPOTENT,
      },
    })
    .input(z.object({ id: RunId }))
    .output(RunDetail),
  /**
   * Interrumpe lo que la corrida tiene en marcha: es `pause` con `now`. El agente en curso se detiene con su sesión
   * guardada y `resume` la retoma donde iba, sin gastar intento.
   */
  interrupt: base
    .meta({
      mcp: {
        action: "interrupt_run",
        description: "Interrumpe ya al agente en curso de una corrida (la pausa con `now`). Su sesión queda guardada y `resume_run` la retoma donde iba.",
        annotations: DESTRUCTIVE_IDEMPOTENT,
      },
    })
    .input(z.object({ id: RunId }))
    .output(RunDetail),
  /**
   * "Reintentar desde acá": el nodo del paso corre de nuevo como una visita nueva con sesión nueva, y lo que la
   * corrida tenía en marcha (el paso en curso, sus ramas, sus corridas hijas) se cancela. Cierra la decisión que
   * la estacionaba. Devuelve la corrida del paso. `NOT_FOUND` si no existe el paso; `BAD_REQUEST` si su corrida no
   * está viva o el paso es una rama o el join de un parallel (se reintenta el parallel).
   */
  retryStep: base
    .meta({
      mcp: {
        action: "retry_step",
        description: "Reintenta desde un paso: su nodo corre de nuevo con sesión nueva y lo que la corrida tenía en marcha se cancela. Cierra la decisión que la estacionaba.",
        annotations: { ...SAFE, idempotentHint: false },
      },
    })
    .input(z.object({ stepId: StepRunId }))
    .output(RunDetail),
  /**
   * Le deja un mensaje al agente de un paso y retoma su sesión con él: si está en curso lo interrumpe, si está pending
   * lo marca, y si es el paso en que la corrida espera una decisión `needs_human`, la cierra y retoma la última
   * sesión del paso. `BAD_REQUEST` si el paso no es de un agente o no está en uno de esos estados.
   */
  steerStep: base
    .meta({
      mcp: {
        action: "steer_step",
        description: "Le deja un mensaje al agente de un paso y retoma su sesión con él (si está en curso, lo interrumpe).",
        annotations: { ...SAFE, idempotentHint: false },
      },
    })
    .input(z.object({ stepId: StepRunId, message: z.string().min(1) }))
    .output(RunDetail),
  /**
   * Sigue el edge de `outcome` sin ejecutar el paso (o sin terminar de esperarlo). Solo pasos `action` y `wait`
   * (decisión #44) y solo un `outcome` que el nodo declara. `BAD_REQUEST` con un agente, una rama de parallel, un
   * outcome que el nodo no declara o un paso que la corrida ya no tiene en marcha.
   */
  forceOutcome: base.input(z.object({ stepId: StepRunId, outcome: z.string().min(1) })).output(RunDetail),
};

const imports = {
  /**
   * Importa el historial del clanker-loop (`docs/design.html#d-data`, "Migración desde el clanker-loop"):
   * proyectos, issues, PRs y las corridas de `metrics.jsonl` con sus métricas. Solo lee `from` y se puede
   * repetir: cada corrida lleva una clave de origen y lo ya importado no se duplica. Emite `import.completed`.
   * Sin `meta.mcp`: lee archivos del disco de la persona. `BAD_REQUEST` si `from` no es una carpeta del
   * loop (sin `metrics.jsonl`) o una fila no cumple el formato.
   */
  legacy: base.input(LegacyImportInput).output(LegacyImportResult),
};

const metrics = {
  /** Por costo, de más a menos. */
  byRole: base.meta({
    mcp: {
      action: "metrics_by_role",
      description: "Agrupa por rol el costo (en millonésimas de USD), tokens y corridas cerradas en que actuó, de mayor a menor costo. Filtra por proyecto, fechas de cierre y origen (`imported`).",
      annotations: READ_ONLY,
    },
  }).input(MetricsFilter.default({})).output(z.array(RoleMetrics)),
  /** Por día de cierre, del más antiguo al más reciente. */
  byDay: base.meta({
    mcp: {
      action: "metrics_by_day",
      description: "Agrupa por día de cierre el conteo de corridas raíz y costo (en millonésimas de USD). `utcOffsetMinutes` define el desfase para agrupar (UTC por defecto). Filtra por proyecto, fechas de cierre y origen (`imported`).",
      annotations: READ_ONLY,
    },
  }).input(DayMetricsFilter.default({ utcOffsetMinutes: 0 })).output(z.array(DayMetrics)),
  /** Por costo, de más a menos. */
  byModel: base.meta({
    mcp: {
      action: "metrics_by_model",
      description: "Agrupa por modelo el costo (en millonésimas de USD) y tokens de corridas cerradas, de mayor a menor costo. Filtra por proyecto, fechas de cierre y origen (`imported`).",
      annotations: READ_ONLY,
    },
  }).input(MetricsFilter.default({})).output(z.array(ModelMetrics)),
  /** Por costo, de más a menos: lo que gastó cada nodo de cada flujo. Sin las corridas importadas. */
  byStep: base.meta({
    mcp: {
      action: "metrics_by_step",
      description: "Agrupa por flujo y nodo las visitas con costo y su costo (en millonésimas de USD). No incluye corridas importadas porque no tienen pasos. Filtra por proyecto y fechas de cierre.",
      annotations: READ_ONLY,
    },
  }).input(MetricsFilter.default({})).output(z.array(StepMetrics)),
  /** Por costo, de más a menos: cada issue con su costo y sus rondas. */
  byIssue: base.meta({
    mcp: {
      action: "metrics_by_issue",
      description: "Agrupa por issue las corridas raíz cerradas, su costo (en millonésimas de USD) y las rondas por contador, de mayor a menor costo. Filtra por proyecto, fechas de cierre y origen (`imported`).",
      annotations: READ_ONLY,
    },
  }).input(MetricsFilter.default({})).output(z.array(IssueMetrics)),
};

const decisions = {
  /** La bandeja: de la más reciente a la más antigua. Sin filtro trae todas, resueltas incluidas. */
  list: base
    .meta({ mcp: { tool: "list", kind: "decision" } })
    .input(DecisionFilter.default({}))
    .output(z.array(Decision)),
  /** `NOT_FOUND` si no existe. */
  get: base
    .meta({ mcp: { tool: "get", kind: "decision" } })
    .input(z.object({ id: DecisionId }))
    .output(Decision),
  /**
   * Resuelve la decisión que tiene estacionada una corrida y la devuelve ya cerrada. La opción es una
   * de `options`: en un gate, el outcome con que sigue el flujo; en un `needs_human`, `retry`,
   * `force:<outcome>` o `cancel`; en el tope de una corrida, `continue` o `cancel`. La corrida vuelve a
   * la cola de su carril. Una decisión que no bloquea (nota, pregunta, alerta) no tiene corrida: se
   * cierra `answered` con `option` tal cual, una de sus opciones o un texto libre. `NOT_FOUND` si no
   * existe; `BAD_REQUEST` si ya se resolvió, un gate o `needs_human` no tiene su corrida esperándola o
   * la opción no es suya.
   */
  resolve: base
    .meta({
      mcp: {
        action: "resolve_decision",
        description: "Resuelve una decisión pendiente con una de sus `options` (`get` o `list` de kind `decision` las muestran); la corrida estacionada sigue. Una decisión resuelta no se puede resolver otra vez.",
        // Un gate guarda justo los pasos que publican (merge, push): elegir su outcome los deja correr.
        annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    })
    .input(z.object({ id: DecisionId, option: z.string().min(1) }))
    .output(Decision),
};

const learnings = {
  /** De la más reciente a la más antigua. Sin filtro trae todos, rechazados y archivados incluidos. */
  list: base.meta({ mcp: { tool: "list", kind: "learning" } }).input(LearningFilter.default({})).output(z.array(Learning)),
  /** `NOT_FOUND` si no existe. */
  get: base
    .meta({ mcp: { tool: "get", kind: "learning" } })
    .input(z.object({ id: LearningId }))
    .output(Learning),
  /**
   * Deja un learning de una persona en `proposed` y emite `learning.proposed`. Si el mismo texto ya existe en
   * ese alcance, devuelve el que había (cualquiera sea su estado) y no emite nada. `BAD_REQUEST` si no trae
   * exactamente uno de `projectId` o `repoId`.
   */
  propose: base
    .meta({
      mcp: {
        action: "propose_learning",
        description:
          "Propone un learning (una línea que un agente futuro necesita saber) para un proyecto o un repo, con `projectId` o `repoId`. Queda `proposed`: una persona lo aprueba en la app y recién entonces entra a los briefs. Si el texto ya existe en ese alcance devuelve el que había.",
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    })
    .input(NewLearning)
    .output(Learning),
  /**
   * Un `proposed`, `rejected` o `archived` pasa a `approved`: desde la próxima corrida entra a los briefs de
   * su alcance y sus roles. Emite `learning.approved`. Uno ya aprobado se devuelve igual, sin evento.
   * Solo lo pide una persona desde la app (`origin: "ui"`): `FORBIDDEN` para CLI y MCP. `NOT_FOUND` si no existe.
   */
  approve: base.input(z.object({ id: LearningId })).output(Learning),
  /**
   * Un `proposed` pasa a `rejected` y uno `approved` a `archived` (se retira): ninguno entra a un brief.
   * Emite `learning.rejected`. Uno que ya está `rejected` o `archived` se devuelve igual, sin evento.
   * `NOT_FOUND` si no existe.
   */
  reject: base.meta({
    mcp: {
      action: "reject_learning",
      description: "Rechaza un learning propuesto. Si ya estaba aprobado, lo retira (`archived`) y deja de entrar en los briefs. Conserva el historial.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ id: LearningId })).output(Learning),
  /**
   * Cambia texto, roles o tags, en cualquier estado; los campos que faltan quedan como estaban. Uno `approved` solo
   * se edita desde la app (`FORBIDDEN` para CLI y MCP). `NOT_FOUND` si no existe; `BAD_REQUEST` si el texto nuevo
   * ya existe en su alcance.
   */
  update: base.meta({
    mcp: {
      action: "update_learning",
      description: "Cambia el texto, roles o tags de un learning sin cambiar su alcance ni su estado. Solo se cambian los campos presentes. Los learnings aprobados solo se editan desde la app.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(LearningPatch).output(Learning),
  /**
   * Revisa con el criterio de proponer (reutilizable, no obvio, comprobado, una línea) los `proposed` de un agente,
   * con un agente barato (haiku). No cambia nada: devuelve un veredicto por learning y la razón de cada uno. Archivar
   * los que no cumplen es `archive`, tras la confirmación de una persona. `BAD_REQUEST` si el agente no responde.
   */
  screen: base.meta({
    mcp: {
      action: "screen_learnings",
      description: "Envía a Claude Haiku el texto de los learnings propuestos por agentes y devuelve un veredicto y motivo por cada uno. Gasta tokens (cuota de la suscripción o costo de API). Usa `projectId` para acotar el gasto. No archiva ni modifica learnings.",
      annotations: SAFE_EXTERNAL,
    },
  }).input(z.object({ projectId: ProjectId.optional() }).default({})).output(z.array(LearningVerdict)),
  /**
   * Un `proposed` pasa a `archived` (no entra a ningún brief y se puede volver a aprobar). Emite `learning.rejected`.
   * Uno que ya no está `proposed` se devuelve igual, sin evento. `NOT_FOUND` si algún id no existe.
   */
  archive: base.meta({
    mcp: {
      action: "archive_learnings",
      description: "Archiva por id los learnings que sigan propuestos. No modifica los que ya están en otro estado y no borra su historial. Confirma qué propuestas archivar antes de llamar.",
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
  }).input(z.object({ ids: z.array(LearningId).min(1) })).output(z.array(Learning)),
};

/** Flujos, roles, perfiles, recetas y packs: lo versionado en `defs`, leído por kind. */
const defs = {
  /** Las vigentes del kind con su versión vigente, por slug; las archivadas solo con `includeArchived`. */
  list: base
    .meta({ mcp: { tool: "list", kind: DEF_MCP_KINDS } })
    .input(DefFilter)
    .output(z.array(DefRecord)),
  /** `NOT_FOUND` si el id no existe en ese kind o no tiene esa versión. */
  get: base
    .meta({ mcp: { tool: "get", kind: DEF_MCP_KINDS } })
    .input(DefRef)
    .output(DefRecord),
  /**
   * Crea una def de scope `user` (o `repo`) con su versión 1. Valida el body con el esquema del kind y, en un
   * flujo, con `flows.validate`: sus errores llegan como `BAD_REQUEST`, o en `errors` con `dryRun`. También es
   * un error que ya exista esa def (archivada o no), que `repoId` no vaya con scope `repo` o que el slug de un
   * flujo no sea el `id` de su body. Emite `def.versioned` con el origin de quien llama.
   */
  create: base
    .meta({ mcp: { tool: "create", kind: DEF_WRITE_KINDS } })
    .input(DefCreate)
    .output(DefWrite),
  /**
   * Reemplaza el body de la def (por su id o su slug) y guarda una versión nueva si cambió (el mismo contenido no suma versiones ni emite
   * eventos). Con `dryRun` solo valida y devuelve el diff contra la versión vigente. Para deshacer un cambio,
   * `get` de la versión anterior y `update` con su body. `NOT_FOUND` si no existe; `BAD_REQUEST` si el body es
   * inválido, la def está archivada o su scope es `builtin` o `pack` (los regenera el core: pisarlas es
   * `create` con scope `user` y el mismo slug). Las corridas en curso siguen con la versión que fijaron.
   */
  update: base
    .meta({ mcp: { tool: "update", kind: DEF_WRITE_KINDS } })
    .input(DefUpdate)
    .output(DefWrite),
  /**
   * Archiva la def (`restore` la deshace): deja de resolverse por slug, pero conserva sus versiones y no toca
   * las corridas que la usaron ni su historial. Archivar una ya archivada no cambia nada. `NOT_FOUND` si no
   * existe; `BAD_REQUEST` si su scope es `builtin` o `pack`. Emite `def.archived`.
   */
  archive: base
    .meta({ mcp: { tool: "delete", kind: DEF_WRITE_KINDS } })
    .input(DefArchive)
    .output(DefRecord),
  /** Deshace `archive`; una vigente no cambia. `NOT_FOUND` si no existe; `BAD_REQUEST` si su scope es `builtin` o `pack`. Emite `def.restored`. */
  restore: base.meta({
    mcp: {
      action: "restore_def",
      description: "Restaura una def archivada por `kind` e `id`, sin crear una versión nueva. Si ya está vigente, no cambia. No restaura defs `builtin` ni de packs.",
      annotations: SAFE_IDEMPOTENT,
    },
  }).input(DefArchive).output(DefRecord),
  /**
   * Por runtime (`ProfileRole.runtime`), los modelos y esfuerzos que acepta en un perfil (`model` y `effort`), de menos a
   * más potente, y si este core puede usarlo. Los de opencode salen de `opencode models` (lo que tiene conectado esta
   * máquina). Solo lectura: quien arma un perfil no debe inventarlos.
   */
  agentOptions: base.meta({
    mcp: {
      action: "agent_options",
      description: "Consulta qué runtimes están disponibles y qué modelos y niveles de esfuerzo ofrecen para los perfiles. Puede consultar los catálogos de runtimes conectados; no inicia turnos de agente.",
      annotations: READ_EXTERNAL,
    },
  }).output(AgentOptions),
  /**
   * "Exportar al repo": escribe la def propia (scope `user`) en `.clanker/` del repo (`flows/<slug>.json`,
   * `roles/<slug>.md`, `profiles/<slug>.json`) en un worktree desechable sobre la branch por defecto, pushea una branch
   * nueva y abre un PR en draft con la cuenta de GitHub del repo. Cuando se mergea, quien registre el repo recibe la def
   * (`repos.syncConfig`). `BAD_REQUEST` si la def no es propia o está archivada, el repo no tiene remoto de GitHub ni
   * cuenta conectada, o el archivo ya está igual en el repo; `NOT_FOUND` si la def o el repo no existen.
   */
  exportToRepo: base.input(DefExportToRepo).output(DefExported),
};

/**
 * Los dispositivos emparejados con un core en modo servidor (`devices.ts`). Ninguno sale por el MCP: aprobar
 * uno es darle el poder de la app, así que `approve` solo lo acepta `origin: "ui"`. `revoke` también lo acepta
 * la CLI, para cortar desde el servidor un dispositivo perdido.
 */
const devices = {
  /** Los dispositivos vigentes (sin los revocados), el más nuevo primero. */
  list: base.output(z.array(Device)),
  /** Las solicitudes de emparejamiento que esperan aprobación y no vencieron. */
  pending: base.output(z.array(PendingPairing)),
  /** Aprueba una solicitud desde un dispositivo ya emparejado. Solo `ui`; `BAD_REQUEST` si el código venció o no existe. */
  approve: base.input(z.object({ code: PairingCode })).output(Device),
  /** Revoca un dispositivo: su llave deja de valer en la próxima request. `NOT_FOUND` si no existe. */
  revoke: base.input(z.object({ id: DeviceId })),
};

export const contract = { system, events, connections, artifacts, issues, trackers, projects, packs, prs, chats, repos, runs, decisions, learnings, metrics, defs, imports, devices };
export type Contract = typeof contract;
