import * as z from "zod";
import { RepoId, RunId, WorkspaceId } from "./domain";

/** `owner/name` del remoto en GitHub. */
export const RepoRemote = z.string().regex(/^[^/\s]+\/[^/\s]+$/, "debe ser `owner/name`");
export type RepoRemote = z.infer<typeof RepoRemote>;

/** Un checkout de git registrado (`docs/design.html#d-data`, tabla `repos`). */
export const Repo = z.object({
  id: RepoId,
  name: z.string().min(1),
  /** Raíz del checkout, ya resuelta (sin symlinks): es única. */
  path: z.string().min(1),
  /** `null` si `origin` no apunta a GitHub. */
  remote: RepoRemote.nullable(),
  defaultBranch: z.string().min(1),
  /**
   * Pisa `appliesWhen` de la estrategia de merge del pack (decisión #33 del diseño): `on` la aplica aunque no
   * se vea merge-queue en la branch por defecto, `off` no la aplica nunca; `null` lo detecta.
   */
  mergeStrategy: z.enum(["on", "off"]).nullable(),
});
export type Repo = z.infer<typeof Repo>;

/** El nombre es la carpeta si no se da. */
export const NewRepo = z.object({
  path: z.string().min(1),
  name: z.string().min(1).optional(),
});
export type NewRepo = z.infer<typeof NewRepo>;

/** Qué hay de `.clanker/recipe.json` en un repo. */
export const RecipeStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("found") }),
  z.object({ status: z.literal("missing") }),
  /** `message` dice qué campo falla y por qué. */
  z.object({ status: z.literal("invalid"), message: z.string() }),
]);
export type RecipeStatus = z.infer<typeof RecipeStatus>;

/** Un repo registrado con lo que hay de su receta y cómo salió su última prueba (`null` si nunca se probó). */
export const RepoOverview = z.object({
  repo: Repo,
  recipe: RecipeStatus,
  lastTest: z.object({ ok: z.boolean(), at: z.int().nonnegative() }).nullable(),
});
export type RepoOverview = z.infer<typeof RepoOverview>;

/** Un repo de git encontrado en una carpeta, registrado o no. */
export const DetectedRepo = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  remote: RepoRemote.nullable(),
  defaultBranch: z.string().min(1),
  /** El id si ya está registrado. */
  repoId: RepoId.nullable(),
  recipe: RecipeStatus,
});
export type DetectedRepo = z.infer<typeof DetectedRepo>;

export const RecipeTestPhase = z.enum(["requires", "guard", "setup.worktree", "setup.slot"]);
export type RecipeTestPhase = z.infer<typeof RecipeTestPhase>;

/** Un comando de la prueba de la receta. `extract` son las últimas líneas de su salida. */
export const RecipeTestStep = z.object({
  phase: RecipeTestPhase,
  /** El nombre del `requires`, o el comando ya con sus variables. */
  name: z.string(),
  ok: z.boolean(),
  exitCode: z.int(),
  extract: z.string(),
});
export type RecipeTestStep = z.infer<typeof RecipeTestStep>;

/** Se corta en el primer paso rojo, salvo `requires`, donde se prueban todos. */
export const RecipeTestResult = z.object({
  ok: z.boolean(),
  steps: z.array(RecipeTestStep),
});
export type RecipeTestResult = z.infer<typeof RecipeTestResult>;

/**
 * Lo que dejó cargar `.clanker/` de un repo: cuántas defs cambiaron o se crearon (`loaded`), cuántas se archivaron
 * porque su archivo ya no está (`archived`) y los archivos que no se pudieron leer, cada uno con su motivo.
 */
export const RepoConfigSync = z.object({
  loaded: z.int().nonnegative(),
  archived: z.int().nonnegative(),
  errors: z.array(z.object({ file: z.string(), message: z.string() })),
});
export type RepoConfigSync = z.infer<typeof RepoConfigSync>;

/**
 * Un worktree que el core creó para una branch (`docs/design.html#d-ops`, estados del worktree), con el último PR
 * de su branch y si se puede borrar a mano ahora.
 */
export const Worktree = z.object({
  id: WorkspaceId,
  repoId: RepoId,
  repo: z.string(),
  branch: z.string(),
  path: z.string(),
  state: z.enum(["creating", "leased", "idle", "archived"]),
  /** La corrida que lo tiene tomado, también estacionada. */
  runId: RunId.nullable(),
  /** Inicio de la retención. */
  archivedAt: z.int().nullable(),
  sizeBytes: z.int().nonnegative().nullable().optional(),
  /** Venció el plazo pero borrar el worktree podría perder trabajo. */
  retained: z.boolean().optional(),
  /** El PR de la branch que manda (uno abierto o local si lo hay; si no, el último); `null` si nunca tuvo. */
  pr: z.object({ number: z.int().nullable(), state: z.enum(["open", "closed", "merged", "local"]) }).nullable(),
  /** Por qué no se puede borrar ahora (en uso, cambios sin commitear, commits sin pushear); `null` si se puede. */
  blocked: z.string().nullable(),
});
export type Worktree = z.infer<typeof Worktree>;

/** Estimación para el lote completo; evita mostrar un total parcial si falló una medición. */
export function worktreeBytes(rows: Worktree[]): number | null {
  let total = 0;
  for (const row of rows) {
    if (row.sizeBytes == null) return null;
    total += row.sizeBytes;
  }
  return total;
}

/** Cómo terminó el pedido de borrar un worktree: `kept` lleva el motivo; `missing` es que ya no existía. */
export const WorktreeRemoval = z.object({
  id: WorkspaceId,
  outcome: z.enum(["removed", "kept", "missing"]),
  reason: z.string().nullable(),
});
export type WorktreeRemoval = z.infer<typeof WorktreeRemoval>;
