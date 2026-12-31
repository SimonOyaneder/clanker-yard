import * as z from "zod";
import { ContextRef } from "./agents";
import { ProjectId } from "./domain";

// El formato de un pack de convenciones: `docs/design.html#packs` y `#d-ops` ("Packs: esquema y pack
// de ejemplo"). Es declarativo: el core no tiene un solo `if` por organización, solo lee estas claves.
// Sin pack, cada clave toma el valor neutro de `PackSettings` (todo vacío o ausente).

const IDENTIFIER = /^[A-Za-z][\w-]*$/;

/** Un patrón que el core compila con `new RegExp`: uno roto se rechaza al cargar el pack, no al usarlo. */
const Pattern = z.string().min(1).superRefine((source, ctx) => {
  try {
    new RegExp(source);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: `no es una expresión regular válida: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
});

/** Quién cuenta como humano: lo que `ignore` captura es un bot o una cuenta del sistema. */
const Actors = z.strictObject({
  ignore: Pattern.optional(),
  /** Cuerpo de review que no cuenta como comentario (un "LGTM" solo). Se evalúa sin distinguir mayúsculas. */
  silentReviewBody: Pattern.optional(),
});

/** Cómo se pinta un nivel de señal: `ok` verde, `warn` ámbar, `bad` rojo. */
export const SignalTone = z.enum(["ok", "warn", "bad"]);
const Tone = SignalTone;

/** Un dato de un PR que el pack saca de sus labels y la UI muestra como chip, por ejemplo el riesgo que pone un bot como label. */
const Signal = z
  .strictObject({
    id: z.string().regex(IDENTIFIER),
    source: z.literal("label"),
    match: z.string().min(1),
    /** Flags de la regex `match`, por ejemplo `i`. */
    flags: z.string().optional(),
    /** Valores del grupo capturado que significan otro nivel (`medium` es `mid`). */
    alias: z.record(z.string(), z.string()).optional(),
    /** Qué dice la UI cuando el PR no tiene la señal. */
    empty: z.string().optional(),
    levels: z
      .record(
        z.string().min(1),
        z.strictObject({ label: z.string().min(1), tone: Tone, hint: z.string().min(1) }),
      )
      .refine((levels) => Object.keys(levels).length > 0, { message: "una señal necesita al menos un nivel" }),
  })
  .superRefine((signal, ctx) => {
    try {
      new RegExp(signal.match, signal.flags);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        path: ["match"],
        message: `no es una expresión regular válida con las flags "${signal.flags ?? ""}": ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  });
export type Signal = z.infer<typeof Signal>;

/** Cómo se le pide una review al bot. */
const BotRequest = z.strictObject({ type: z.literal("comment"), body: z.string().min(1) });

const ReviewState = z.enum(["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]);

/** Cuándo una review del bot es un LGTM. */
const BotLgtm = z.strictObject({
  /** El estado de la review, o los estados que valen (un bot que a veces aprueba y a veces solo comenta su LGTM). */
  reviewState: z.union([ReviewState, z.array(ReviewState).min(1)]),
  bodyMatch: Pattern.optional(),
  /** El LGTM solo vale si es sobre el head actual del PR. */
  sameSha: z.boolean().optional(),
});

/**
 * Una segunda review del mismo bot que se pide aparte y solo cuando el PR toca ciertos archivos (p. ej. la de
 * documentación). Sus reviews no son las de código: `reviewMatch` las separa.
 */
const DocsReview = z.strictObject({
  request: BotRequest,
  /** Una review del bot cuyo cuerpo calza es de esta review, no de la de código. */
  reviewMatch: Pattern,
  lgtm: BotLgtm,
  /**
   * Qué archivos del PR la piden, por repo (`owner/name`): globs de `path.matchesGlob` contra las rutas que el PR
   * cambia. Un repo que no aparece no la pide.
   */
  paths: z
    .array(z.strictObject({ repos: z.array(z.string().min(1)).min(1), globs: z.array(z.string().min(1)).min(1) }))
    .min(1),
});

/** Cómo reconocer un resultado del bot entre sus reviews: GitHub también crea una por cada respuesta suya en un thread. */
const BotVerdict = z.strictObject({
  /** Solo una review cuyo cuerpo calza es un resultado. El primer grupo, si lo hay, es el id que `check` compara. */
  match: Pattern,
  /** Un resultado que calza quedó a medias: no trae hallazgos que atender, hay que pedirlo de nuevo. */
  incomplete: Pattern.optional(),
  /**
   * El check que el bot deja por cada review de código. El primer grupo de `id`, sobre el `external_id` del check, tiene
   * que ser el id del resultado para que un LGTM sobre el head valga; mientras el check corre, hay una ronda en curso.
   */
  check: z.strictObject({ name: z.string().min(1), id: Pattern }).optional(),
});

/**
 * El bot administra los threads de su review de código: lee las respuestas, decide si cada uno sigue abierto, contesta
 * en el thread y lo resuelve o lo reabre él. El core los responde pero no los resuelve, y espera su decisión.
 */
const BotThreads = z.strictObject({
  /** Qué respuesta del bot en un thread acepta el arreglo, acepta el descarte o lo deja abierto. */
  decisions: z.strictObject({ fixed: Pattern, declined: Pattern, open: Pattern }),
  /** Cuánto se espera al bot, desde la última respuesta o decisión, antes de pedir otra ronda. */
  waitSec: z.number().positive().default(600),
  /** Cuántas rondas se piden como máximo sobre un mismo head. */
  maxRequestsPerHead: z.int().positive().default(3),
  /** Cuántas veces puede dejar abierto un mismo thread antes de que decida una persona. */
  maxInsisted: z.int().positive().default(3),
});

/** El bot de review del repo (en el pack de ejemplo, `review-bot`). */
const ReviewBot = z.strictObject({
  logins: z.array(z.string().min(1)).min(1),
  request: BotRequest,
  lgtm: BotLgtm,
  timeoutSec: z.number().positive().optional(),
  /** Autores cuyos threads el core puede resolver después de responderlos. */
  resolvableAuthors: z.array(z.string().min(1)).optional(),
  docs: DocsReview.optional(),
  /** Sin esto, toda review del bot es un resultado. */
  verdict: BotVerdict.optional(),
  /** Sin esto, el core resuelve los threads del bot después de responderlos. */
  threads: BotThreads.optional(),
});

const CheckState = z.enum(["SUCCESS", "SKIPPED", "NEUTRAL", "FAILURE", "ERROR", "PENDING"]);

/** Qué checks cuentan para "CI verde". Sin esto: los checks requeridos de la branch protection. */
const CiRules = z.strictObject({
  ignoreChecks: z.array(z.string().min(1)).optional(),
  okStates: z.array(CheckState).optional(),
  /** Checks que fallan sin culpa del cambio: el estado del PR los marca antes de que un agente los triagee. */
  knownFlaky: z.array(z.string().min(1)).optional(),
  /**
   * Cómo traer el detalle de un check rojo (los tests que fallaron) para el triage: la primera regla cuyo `match`
   * (una regex) calza con la descripción o la URL del check corre `command` en la máquina, con `$1`..`$9` de los
   * grupos del match. P. ej. CircleCI deja en la descripción `circleci run get <id> --failure-report`.
   */
  failureReport: z
    .array(z.strictObject({ match: z.string().min(1), command: z.string().min(1) }))
    .optional(),
});

/** Condiciones que sabe evaluar el core. `offer` y `auto` pueden apoyarse en la lista anterior (`ready`, `offer`). */
const MergeCondition = z.enum([
  "ready",
  "offer",
  "notDraft",
  "approved",
  "ciGreen",
  "baseIsDefault",
  "noConflict",
  "noHumanOpenThreads",
  "noHumanResolvedThreads",
  "notQueued",
  "humanApprover",
  "noHumanTalk",
  "noCouncilOpen",
  "noCouncilEver",
  "notHold",
]);
const MergeReaction = z.enum(["gate", "act", "none"]);

/**
 * Cómo se mergea. Sin estrategia: el botón de GitHub, con una decisión que estaciona solo ese PR.
 * Con `comment` se mergea comentando `command` (en el pack de ejemplo, `/merge`).
 */
const MergeStrategy = z
  .strictObject({
    type: z.literal("comment"),
    command: z.string().min(1),
    /** El check que marca el PR como en cola (merge-queue). */
    queueCheck: z.string().min(1).optional(),
    /** La estrategia solo aplica en repos donde este check aparece en los commits de la branch por defecto. */
    appliesWhen: z.strictObject({ checkSeenOnDefault: z.string().min(1) }).optional(),
    ready: z.array(MergeCondition),
    offer: z.array(MergeCondition),
    auto: z.array(MergeCondition),
    /** Qué hace el core cuando se cumple `offer`: `gate` abre una decisión, `act` mergea, `none` nada. */
    onOffer: MergeReaction,
    /** Lo mismo para `auto`; `gate` lo trata como una oferta. */
    onAuto: MergeReaction,
  })
  .superRefine((strategy, ctx) => {
    // Cada nivel se apoya solo en los de abajo: una lista que se cita a sí misma no se puede evaluar.
    const forbidden = { ready: ["ready", "offer"], offer: ["offer"], auto: [] } as const;
    for (const level of ["ready", "offer", "auto"] as const) {
      strategy[level].forEach((condition, index) => {
        if ((forbidden[level] as readonly string[]).includes(condition)) {
          ctx.addIssue({ code: "custom", path: [level, index], message: `"${condition}" no puede ir en \`${level}\`: cada nivel solo se apoya en los de abajo` });
        }
      });
    }
  });
export type MergeStrategy = z.infer<typeof MergeStrategy>;
export type MergeCondition = z.infer<typeof MergeCondition>;

/** Las convenciones de un pack; un proyecto puede fijar las suyas (`ClankerProject.conventions`). */
export const Conventions = z.strictObject({
  commentPrefix: z.string().optional(),
  councilPrefix: z.string().optional(),
  commits: z.enum(["conventional"]).optional(),
  noAiAttribution: z.boolean().optional(),
  pr: z
    .strictObject({
      /** Ruta relativa al pack. */
      template: z.string().min(1).optional(),
      omitSections: z.array(z.string().min(1)).optional(),
      /** Por nombre de repo privado: rutas que requieren demo en el PR. */
      screenshots: z.record(z.string(), z.strictObject({ added: Pattern.optional(), changed: Pattern.optional() })).optional(),
    })
    .optional(),
  /** Contexto extra por rol (`*` es todos): `skill:commit`, `rule:git-safety`, `repo:AGENTS.md`. */
  context: z.record(z.string().min(1), z.array(ContextRef)).optional(),
});

/**
 * Lo que un pack decide. Con `PackSettings.parse({})` sale la configuración neutra de un repo sin pack:
 * sin señales, sin bot, sin reglas de CI propias y sin estrategia de merge.
 */
export const PackSettings = z.strictObject({
  actors: Actors.default({}),
  signals: z.array(Signal).default([]),
  reviewBot: ReviewBot.optional(),
  ciRules: CiRules.optional(),
  mergeStrategy: MergeStrategy.optional(),
  conventions: Conventions.default({}),
});
export type Conventions = z.infer<typeof Conventions>;
export type PackSettings = z.infer<typeof PackSettings>;

/** Una ruta `.json` dentro de la carpeta del pack: nunca absoluta y nunca fuera de ella. */
const PackFile = z
  .string()
  .refine((path) => path.endsWith(".json"), { message: "debe ser un archivo .json" })
  .refine((path) => !path.startsWith("/") && !path.split(/[\\/]/).includes(".."), {
    message: "debe ser una ruta relativa dentro de la carpeta del pack",
  });

/** Dónde se activa el pack. Un repo o proyecto fuera de este alcance recibe los defaults neutros. */
const Activate = z
  .strictObject({
    githubOrgs: z.array(z.string().min(1)).optional(),
    trackerWorkspaces: z.array(z.string().min(1)).optional(),
    projects: z.array(ProjectId).optional(),
  })
  .refine((a) => [a.githubOrgs, a.trackerWorkspaces, a.projects].some((list) => list && list.length > 0), {
    message: "un pack sin alcance nunca se activaría: lista al menos una org de GitHub, un workspace del tracker o un proyecto",
  });

/** El `pack.json`: el contenido del pack es JSON y los flujos, roles y paquetes de contexto son archivos `.json` junto a él. */
export const Pack = PackSettings.extend({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, "debe ser minúsculas, números y guiones, empezando por una letra"),
  /** Versión del pack: se sube a propósito cuando cambia algo. */
  version: z.int().positive(),
  activate: Activate,
  /** Flujos (`FlowDef`) que el pack trae; entran como defs con scope `pack`. */
  flows: z.array(PackFile).default([]),
  /** Roles (`Role`) que el pack trae; el slug es el nombre del archivo sin `.json`. */
  roles: z.array(PackFile).default([]),
  /** Paquetes de contexto (`ContextPackage`: referencias, nunca copias) que el pack trae; el slug es el nombre del archivo sin `.json`. */
  contexts: z.array(PackFile).default([]),
});
export type Pack = z.infer<typeof Pack>;

/** El JSON Schema del `pack.json` tal como se escribe (los defaults son opcionales). */
export const packJsonSchema = z.toJSONSchema(Pack, { io: "input" });

/** De dónde sale el pack que está activo: `factory` viene con la app, `installed` es una carpeta en `<dataDir>/packs`. */
export const PackOrigin = z.enum(["factory", "installed"]);
export type PackOrigin = z.infer<typeof PackOrigin>;

/** Un pack activo tal como lo lista Ajustes: su versión, a quién cubre y de dónde sale. */
export const PackInfo = z.object({
  id: z.string(),
  version: z.int().positive(),
  origin: PackOrigin,
  activate: Activate,
});
export type PackInfo = z.infer<typeof PackInfo>;

/** A quién se le pregunta por su pack: lo que se sabe de un repo o de un proyecto. */
export const PackScope = z.object({
  githubOrg: z.string().min(1).optional(),
  trackerWorkspace: z.string().min(1).optional(),
  projectId: ProjectId.optional(),
});
export type PackScope = z.infer<typeof PackScope>;

/** Lo que `packFor` entrega: la configuración y el pack del que sale (`null` si son los defaults neutros). */
export type ResolvedPack = PackSettings & { id: string | null };
