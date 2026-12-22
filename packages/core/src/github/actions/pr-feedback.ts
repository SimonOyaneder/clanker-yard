import { execFile } from "node:child_process";
import { matchesGlob } from "node:path";
import { PrRef, type ResolvedPack } from "@clanker/api";
import * as z from "zod";
import { ApplyArgs, cleanMessage } from "../../commits/apply";
import type { Connections } from "../../connections/connections";
import { PermanentActionError, type ActionCtx, type ActionDef, type ActionResult } from "../../flows/catalog";
import { OUTPUT_INLINE_MAX_BYTES } from "../../flows/run-reads";
import type { Packs } from "../../packs/packs";
import type { Workspaces } from "../../workspaces/workspaces";
import type { GitHubClient } from "../client";
import { fetchPr, PrNotFoundError, type PrNode, type RawThread } from "../pr-query";
import { isBotThread, isDocsThread, planRequest, readManaged } from "../bot-threads";
import { answered, botOf, failedBotCheck, humanTest } from "../pr-state";

// Lo que el core escribe en un PR además de publicarlo: comentarios, respuestas a threads, resolverlos y
// pedirle review al bot (`docs/design.html#d-agents`, biblioteca de acciones). Todo sale con el token de
// la cuenta del PR, o sea con la identidad del usuario, y lo que dice cada pack (prefijo de los
// comentarios, bot, autores resolubles, prefijo del council) se lee del pack de la org del repo.

/** Pausa entre dos escrituras seguidas: GitHub limita las escrituras de contenido (cuota secundaria). */
const WRITE_GAP_MS = 1000;

/** Un thread se nombra por el id de su primer comentario (el `fullDatabaseId`), como los ítems de triage. */
const ThreadId = z.union([z.string().min(1), z.int()]).transform(String);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const onAbort = () => (clearTimeout(timer), reject(signal.reason));
    const timer = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

export interface PrFeedbackDeps {
  connections: Pick<Connections, "githubClient">;
  packs: Packs;
  /** Cómo se espera entre escrituras; los tests la reemplazan para no esperar. */
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Corre el comando de `ciRules.failureReport` y devuelve lo que imprimió; los tests lo reemplazan. */
  runReport?: (command: string, signal: AbortSignal) => Promise<string>;
}

type Target = { client: GitHubClient; owner: string; name: string; number: number; pack: ResolvedPack };

/** Un PR que no existe no se arregla reintentando (un 401 ya dejó la cuenta revocada en el cliente). */
async function onPr<T>(deps: PrFeedbackDeps, ref: PrRef, run: (target: Target) => Promise<T>): Promise<T> {
  const [owner, name] = ref.repo.split("/") as [string, string];
  const target = { client: deps.connections.githubClient(ref.account), owner, name, number: ref.number, pack: deps.packs.packFor({ githubOrg: owner }) };
  try {
    return await run(target);
  } catch (error) {
    if (error instanceof PrNotFoundError) throw new PermanentActionError(error.message, { cause: error });
    throw error;
  }
}

/** Corre cada escritura de una acción con `WRITE_GAP_MS` desde la anterior. */
function spaced(deps: PrFeedbackDeps, signal: AbortSignal) {
  let wrote = false;
  return async <T>(write: () => Promise<T>): Promise<T> => {
    if (wrote) await (deps.pause ?? sleep)(WRITE_GAP_MS, signal);
    wrote = true;
    return write();
  };
}

/** La marca que identifica un comentario o respuesta del core: sin ella un reintento lo duplicaría. */
const markerOf = (key: string) => `<!-- clanker:${key} -->`;

/** El texto sin líneas que lo firmen como hecho por una IA, con el prefijo de comentarios del pack. */
const withPrefix = (pack: ResolvedPack, text: string) => `${pack.conventions.commentPrefix ?? ""}${cleanMessage(text)}`;

const IssueComment = z.object({ id: z.number(), body: z.string().nullable(), created_at: z.string(), html_url: z.string() });

const COMMENTS_ROUTE = "/repos/{owner}/{repo}/issues/{issue_number}/comments";

async function postComment({ client, owner, name, number }: Target, body: string, write: ReturnType<typeof spaced>) {
  const { data } = await write(() => client.request(`POST ${COMMENTS_ROUTE}`, { owner, repo: name, issue_number: number, body }));
  return IssueComment.parse(data);
}

/** Publica un comentario de la conversación del PR salvo que ya exista uno con la marca de `key`. */
async function ensureComment(
  target: Target,
  { key, body }: { key: string; body: string },
  write: ReturnType<typeof spaced>,
): Promise<{ created: boolean; comment: z.infer<typeof IssueComment> }> {
  const { client, owner, name, number } = target;
  const marker = markerOf(key);
  const PAGE = 100;
  for (let page = 1; ; page++) {
    const { data } = await client.request(`GET ${COMMENTS_ROUTE}`, { owner, repo: name, issue_number: number, per_page: PAGE, page });
    const comments = z.array(IssueComment).parse(data);
    const found = comments.find((c) => c.body?.includes(marker));
    if (found) return { created: false, comment: found };
    if (comments.length < PAGE) break;
  }
  return { created: true, comment: await postComment(target, `${body}\n\n${marker}`, write) };
}

/**
 * Pide la review al bot del pack con su comando exacto, sin prefijo ni marca HTML: el clanker-loop
 * comenta el comando solo, y lo que el bot hace con otro texto en el comentario no está a la vista (su
 * disparador puede exigir apenas que lo contenga). Sin marca no se puede buscar antes de publicar:
 * que un reintento no lo duplique lo da `ctx.once`, y si el proceso muere entre el comentario y el
 * guardado, el reintento comenta otra vez. `undefined`: el pack no tiene bot.
 *
 * Antes de pedirla resuelve los threads de autores resolubles que ya tienen una respuesta con el prefijo de
 * comentarios y siguen abiertos (una respuesta a mano, o un paso que respondió y murió antes de resolver): el
 * bot no vuelve a revisar mientras sus threads sigan abiertos y contesta que los anteriores siguen vigentes. Los que
 * administra el bot (`reviewBot.threads`) no se tocan, y a ese bot no se le pide de nuevo lo que ya tiene en curso o
 * no cambió (`planRequest`): `requestedAt` es entonces desde cuándo vale su respuesta, y `capped` que ya no se le
 * puede pedir más sobre este head.
 */
async function requestBot(deps: PrFeedbackDeps, target: Target, ctx: ActionCtx, write: ReturnType<typeof spaced>): Promise<{ requestedAt: number; capped?: true; followUp?: true } | undefined> {
  const bot = target.pack.reviewBot;
  if (!bot) return undefined;
  return ctx.once("requestBot", async () => {
    const node = await resolveAnswered(target, write);
    const plan = planRequest(node, bot, { failedAt: failedBotCheck(node, target.pack).failedCheckStartedAt, now: (deps.now ?? Date.now)() });
    if (plan.type === "wait") return { requestedAt: plan.requestedAt, ...(plan.capped && { capped: true as const }), ...(plan.followUp && { followUp: true as const }) };
    const comment = await postComment(target, bot.request.body, write);
    return { requestedAt: Date.parse(comment.created_at) };
  });
}

/** Los threads del bot de review que él mismo resuelve: los de código, salvo que en este PR haya demostrado que no. */
function managedByBot(node: PrNode, { reviewBot }: ResolvedPack): (thread: RawThread) => boolean {
  const managed = reviewBot && readManaged(node, reviewBot);
  if (!managed) return () => false;
  const legacy = new Set(managed.legacy.map((t) => t.thread.id));
  return (thread) => isBotThread(thread, reviewBot) && !isDocsThread(node, reviewBot, thread) && !legacy.has(thread.id);
}

/** Devuelve el PR como estaba antes de resolver. */
async function resolveAnswered(target: Target, write: ReturnType<typeof spaced>): Promise<PrNode> {
  const { client, owner, name, number, pack } = target;
  const node = await fetchPr(client, { owner, name }, number);
  const managed = managedByBot(node, pack);
  for (const thread of node.reviewThreads) {
    if (thread.isResolved || ownerOf(thread, pack) !== "resolvable" || managed(thread) || !answered(thread, pack.conventions.commentPrefix)) continue;
    await resolveThread(client, thread, write);
  }
  return node;
}

export const RESOLVE_THREAD = `mutation ResolveThread($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }`;

type ThreadOwner = "council" | "resolvable" | "automation" | "human";

/**
 * De quién es un thread: de quien escribe su primer comentario. Council (por el prefijo del pack, sea
 * quien sea el autor) antes que un autor resoluble del pack, antes que un bot o cuenta de sistema; el
 * resto es un humano.
 */
function ownerOf(thread: RawThread, pack: ResolvedPack): ThreadOwner {
  const first = thread.comments.nodes[0]!;
  const councilPrefix = pack.conventions.councilPrefix;
  if (councilPrefix && first.body.startsWith(councilPrefix)) return "council";
  if (first.author && pack.reviewBot?.resolvableAuthors?.includes(first.author.login)) return "resolvable";
  return humanTest(pack)(first.author) ? "human" : "automation";
}

/** El thread cuyo primer comentario es `id`, con lo que el core sabe de él. */
function findThread(node: PrNode, pack: ResolvedPack, id: string) {
  const thread = node.reviewThreads.find((t) => t.comments.nodes[0]?.fullDatabaseId === id);
  return thread && { thread, owner: ownerOf(thread, pack) };
}

async function resolveThread(client: GitHubClient, thread: RawThread, write: ReturnType<typeof spaced>): Promise<void> {
  await write(() => client.graphql(RESOLVE_THREAD, { id: thread.id }));
}

const CommentArgs = z.object({ pr: PrRef, body: z.string().min(1) });

/**
 * `pr.comment`: un comentario en la conversación del PR, con el prefijo de comentarios del pack. Lleva
 * `<!-- clanker:clave -->` con la `key` del paso y se busca antes de publicar, así que re-ejecutar no
 * lo duplica. Output: `{ created, url }` (`created: false` si ya estaba).
 */
export function prCommentAction(deps: PrFeedbackDeps): ActionDef<typeof CommentArgs> {
  return {
    name: "pr.comment",
    args: CommentArgs,
    outcomes: ["ok"],
    effects: "remote",
    run: (args, ctx) =>
      onPr(deps, args.pr, async (target) => {
        if (cleanMessage(args.body) === "") throw new PermanentActionError("pr.comment no tiene texto que publicar.");
        const body = withPrefix(target.pack, args.body);
        const { created, comment } = await ensureComment(target, { key: ctx.key, body }, spaced(deps, ctx.signal));
        return { outcome: "ok", output: { created, url: comment.html_url } };
      }),
  };
}

const ResolveArgs = z.object({ pr: PrRef, thread: ThreadId });

/**
 * `pr.resolveThread`: resuelve un thread solo si lo abrió un autor de `reviewBot.resolvableAuthors` del
 * pack. Los de humanos, los de council (cualquier autor) y los de cuentas que el pack no lista se
 * rechazan con outcome `refused` y `reason`, sin tocar GitHub, igual que los que administra el bot (`reviewBot.threads`).
 */
export function prResolveThreadAction(deps: PrFeedbackDeps): ActionDef<typeof ResolveArgs> {
  return {
    name: "pr.resolveThread",
    args: ResolveArgs,
    outcomes: ["ok", "refused"],
    effects: "remote",
    run: (args, ctx) =>
      onPr(deps, args.pr, async ({ client, owner, name, number, pack }) => {
        const node = await fetchPr(client, { owner, name }, number);
        const found = findThread(node, pack, args.thread);
        if (!found) return { outcome: "refused", output: { reason: `El PR no tiene un thread abierto por el comentario ${args.thread}.` } };
        if (found.owner !== "resolvable") return { outcome: "refused", output: { reason: `El thread es de ${found.owner}: el core no lo resuelve.` } };
        if (managedByBot(node, pack)(found.thread)) return { outcome: "refused", output: { reason: "El thread lo administra el bot de review: lo resuelve él cuando acepta la respuesta." } };
        if (!found.thread.isResolved) await resolveThread(client, found.thread, spaced(deps, ctx.signal));
        return { outcome: "ok", output: {} };
      }),
  };
}

const ReplyArgs = z.object({
  pr: PrRef,
  /**
   * El reporte del triage: cada ítem es un thread por el id de su primer comentario. Sin reporte (el flujo
   * llegó aquí sin triage del bot, p. ej. tras un CI rojo) no hay a quién responder.
   */
  triage: z
    .object({ items: z.array(z.object({ id: ThreadId, reply: z.string().optional(), fix: z.string().optional() })) })
    .nullish()
    .transform((triage) => triage ?? { items: [] }),
  /** El sha del fixup que arregló cada ítem (`pr.pushFixups`): sin `reply`, es lo que se le dice al thread. */
  shas: z.record(z.string(), z.string()).default({}),
  /**
   * Los ítems que el dev no aplicó (`DevWorkReport.rejected`), cada uno con su razón: el thread recibe la
   * razón aunque `shas` traiga un sha para él (`pr.pushFixups` da uno a todo ítem que le pasaron).
   */
  rejected: z
    .array(z.object({ id: ThreadId, reason: z.string() }))
    .nullish()
    .transform((rejected) => rejected ?? []),
  /** Después de responder, vuelve a pedirle review al bot del pack. */
  rerequestBot: z.boolean().default(false),
});

/**
 * `pr.reply`: responde cada ítem del triage en su thread, con el sha del fixup que lo arregló o con la
 * razón (`reply`, o la de `rejected`, que gana) y con el prefijo de comentarios del pack. Después resuelve
 * el thread si es de un autor resoluble del pack; los de council se responden y no se resuelven, y uno ya
 * respondido (otra vuelta del flujo, tras un CI rojo) no se vuelve a responder. Un thread humano solo se
 * responde con el PR en draft. Cada respuesta lleva `<!-- clanker:clave -->` y se busca antes de publicar: un
 * reintento retoma sin duplicar. Un ítem que no es un thread del PR (un check de CI) o sin qué decir se
 * salta. Un thread que administra el bot (`reviewBot.threads`) no se resuelve: se le dice qué se arregló, para que
 * pueda evaluarlo, y no se le vuelve a responder mientras no conteste.
 *
 * Output: `{ replied, resolved, skipped: [{ id, reason }], repliedAt?, requestedAt?, capped? }`; `repliedAt` (ms) es desde
 * cuándo se espera la decisión del bot sobre lo respondido (lo que recibe `pr.botFollowUp`); con `rerequestBot` y un bot
 * en el pack, `requestedAt` es cuándo se le volvió a pedir la review (lo que espera `pr.botReview`).
 */
export function prReplyAction(deps: PrFeedbackDeps): ActionDef<typeof ReplyArgs> {
  return {
    name: "pr.reply",
    args: ReplyArgs,
    outcomes: ["ok"],
    effects: "remote",
    run: (args, ctx) =>
      onPr(deps, args.pr, async (target) => {
        const { client, owner, name, number, pack } = target;
        const node = await fetchPr(client, { owner, name }, number);
        const write = spaced(deps, ctx.signal);
        const out = { replied: [] as string[], resolved: [] as string[], skipped: [] as { id: string; reason: string }[] };

        const managed = managedByBot(node, pack);
        const readings = new Map((pack.reviewBot && readManaged(node, pack.reviewBot)?.threads)?.map((t) => [t.thread.id, t.state]));
        const answeredAt: number[] = [];

        const reasons = new Map(args.rejected.map(({ id, reason }) => [id, reason]));

        for (const { id, reply, fix } of args.triage.items) {
          const skip = (reason: string) => void out.skipped.push({ id, reason });
          const found = findThread(node, pack, id);
          if (!found) {
            skip("no es un thread del PR");
            continue;
          }
          if (found.owner === "human" && !node.isDraft) {
            skip("el thread es de un humano y el PR ya no está en draft");
            continue;
          }
          const sha = args.shas[id];
          const reason = reasons.get(id);
          const ofBot = managed(found.thread);
          const done = sha && (ofBot ? `fixed en ${sha.slice(0, 7)}${fix ? `, ${fix}` : ""}` : `aplicado en ${sha.slice(0, 7)}`);
          const text = reason ?? done ?? reply;
          if (!text || cleanMessage(text) === "") {
            skip("sin sha del fixup ni razón que decir");
            continue;
          }

          const marker = markerOf(`${ctx.key}:${id}`);
          const comments = found.thread.comments.nodes;
          const previous = comments.find((c) => c.body.includes(marker));
          const replied = previous !== undefined;
          const state = readings.get(found.thread.id);
          if (!replied && ofBot && (found.thread.isResolved || state === "awaiting" || state === "closed")) {
            skip("el bot ya decidió sobre este thread o tiene una respuesta por evaluar");
            continue;
          }
          if (!replied && found.owner === "council" && answered(found.thread, pack.conventions.commentPrefix)) {
            skip("el thread de council ya tiene una respuesta");
            continue;
          }
          let repliedAt = previous?.createdAt;
          if (!replied) {
            const body = `${withPrefix(pack, text)}\n\n${marker}`;
            const { data } = await write(() =>
              client.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies", {
                owner,
                repo: name,
                pull_number: number,
                comment_id: Number(id),
                body,
              }),
            );
            repliedAt = z.object({ created_at: z.string() }).parse(data).created_at;
          }
          out.replied.push(id);
          if (ofBot && repliedAt) answeredAt.push(Date.parse(repliedAt));
          if (found.owner === "resolvable" && !ofBot && !found.thread.isResolved) {
            await resolveThread(client, found.thread, write);
            out.resolved.push(id);
          }
        }

        const requested = args.rerequestBot ? await requestBot(deps, target, ctx, write) : undefined;
        return { outcome: "ok", output: { ...out, ...(answeredAt.length > 0 && { repliedAt: Math.min(...answeredAt) - 1 }), ...requested } };
      }),
  };
}

const CouncilThreadsArgs = z.object({ pr: PrRef });

/**
 * `council.threads` (`docs/design.html#d-flows`, plantilla council): los threads de council abiertos del PR,
 * los mismos que cuenta `PrState.threads.councilOpen` (con el prefijo del council del pack, sin resolver y
 * sin una respuesta con el prefijo de comentarios). Output del `ok`: `items`, uno por thread, con la forma
 * de `DevWorkBrief.instructions` (`id` es el del primer comentario, `change` su texto sin el prefijo) y
 * `path` y `line` para que `pr.pushFixups` ate cada ítem a su commit. `none` si no hay ninguno, o si el PR ya
 * no está abierto: no hay nada que atender.
 */
export function councilThreadsAction(deps: PrFeedbackDeps): ActionDef<typeof CouncilThreadsArgs> {
  return {
    name: "council.threads",
    args: CouncilThreadsArgs,
    outcomes: ["ok", "none"],
    effects: "local",
    run: (args) =>
      onPr(deps, args.pr, async ({ client, owner, name, number, pack }): Promise<ActionResult> => {
        const prefix = pack.conventions.councilPrefix;
        if (!prefix) return { outcome: "none" };
        const node = await fetchPr(client, { owner, name }, number);
        const items = (node.state === "OPEN" ? node.reviewThreads : []).flatMap((thread) => {
          const first = thread.comments.nodes[0];
          if (!first?.body.startsWith(prefix) || thread.isResolved || answered(thread, pack.conventions.commentPrefix)) return [];
          const line = first.line == null ? {} : { line: first.line };
          return [{ id: first.fullDatabaseId, path: first.path ?? "", ...line, change: first.body.slice(prefix.length).trim() }];
        });
        return items.length === 0 ? { outcome: "none" } : { outcome: "ok", output: { items } };
      }),
  };
}

const BotThreadsArgs = z.object({ pr: PrRef });

/** El texto de un comentario de bot sin sus marcas HTML (`<!-- ... -->`) ni etiquetas. */
const plainText = (body: string) =>
  body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim();

/**
 * `pr.botThreads`: los threads abiertos de los bots que el pack deja resolver y que no son su bot de review
 * (`reviewBot.resolvableAuthors` menos `reviewBot.logins`, p. ej. un bot de lint o de cobertura que comenta desde
 * el CI), sin resolver y sin una respuesta con el prefijo de comentarios. Los del bot de review los trae
 * `pr.botReview`. Output del `ok`: `items` con la forma de los de `pr.botReview` (`id` es el del primer comentario,
 * `path` y `line` para que `pr.pushFixups` ate cada uno a su commit). `none` si no hay ninguno, si el pack no
 * declara esos bots o si el PR ya no está abierto.
 */
export function prBotThreadsAction(deps: PrFeedbackDeps): ActionDef<typeof BotThreadsArgs> {
  return {
    name: "pr.botThreads",
    args: BotThreadsArgs,
    outcomes: ["ok", "none"],
    effects: "local",
    run: (args) =>
      onPr(deps, args.pr, async ({ client, owner, name, number, pack }): Promise<ActionResult> => {
        const reviewLogins = new Set(pack.reviewBot?.logins ?? []);
        const bots = new Set((pack.reviewBot?.resolvableAuthors ?? []).filter((login) => !reviewLogins.has(login)));
        if (bots.size === 0) return { outcome: "none" };
        const node = await fetchPr(client, { owner, name }, number);
        const items = (node.state === "OPEN" ? node.reviewThreads : []).flatMap((thread) => {
          const first = thread.comments.nodes[0];
          if (!first?.author || !bots.has(first.author.login)) return [];
          if (thread.isResolved || answered(thread, pack.conventions.commentPrefix)) return [];
          return [{ id: first.fullDatabaseId, kind: "bot" as const, ...(first.path && { path: first.path }), ...(first.line != null && { line: first.line }), text: plainText(first.body) }];
        });
        return items.length === 0 ? { outcome: "none" } : { outcome: "ok", output: { items } };
      }),
  };
}

/**
 * Lo que se le pasa al triage de un reporte de falla: el final, donde quedan los tests que fallaron y su error. Es
 * el tope de un ítem; entre todos además caben en `OUTPUT_INLINE_MAX_BYTES`, porque el motor cambia un valor más
 * grande por una referencia y el payload del triage pide la lista de ítems (BA-9227: un reporte de 27 KB lo trabó).
 */
export const FAILURE_REPORT_MAX_CHARS = 30_000;
const REPORT_TIMEOUT_MS = 180_000;

function runReportCommand(command: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], { signal, timeout: REPORT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      // Un reporte de fallas suele salir con exit distinto de 0 (el job falló): lo que importa es lo que imprimió.
      if (error && output.trim() === "") reject(error);
      else resolve(output);
    });
  });
}

type ReportEntry<T extends { text: string }> = { item: T; report?: { command: string; output: string } };

/**
 * Los ítems con el final de cada reporte, lo más largo que quepa: parte de `FAILURE_REPORT_MAX_CHARS` por ítem y
 * baja el tope hasta que el JSON de la lista entra en `OUTPUT_INLINE_MAX_BYTES` (los saltos de línea y lo que no es
 * ASCII pesan más en el JSON que en caracteres). Si ni sin detalle caben, van sin detalle.
 */
function fitReports<T extends { text: string }>(entries: ReportEntry<T>[]): T[] {
  const build = (max: number) =>
    entries.map(({ item, report }) => {
      if (!report) return item;
      const cut = report.output.length > max;
      const tail = cut ? report.output.slice(-max) : report.output;
      return { ...item, text: `${item.text}\n\nDetalle de la falla (\`${report.command}\`${cut ? ", solo el final" : ""}):\n${tail}` };
    });
  const fits = (items: T[]) => Buffer.byteLength(JSON.stringify({ items })) <= OUTPUT_INLINE_MAX_BYTES;
  for (let max = FAILURE_REPORT_MAX_CHARS; max >= 500; max = Math.floor(max * 0.8)) {
    const items = build(max);
    if (fits(items)) return items;
  }
  return build(0);
}

/** Un grupo del match va entre comillas simples: la descripción de un check la escribe un servicio externo. */
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const FailureReportArgs = z.object({
  pr: PrRef,
  /** Los ítems de `pr.ci` (`failures`); sin ellos no hay nada que completar. */
  failures: z
    .array(z.looseObject({ id: z.string(), text: z.string(), description: z.string().optional(), url: z.string().optional() }))
    .nullish()
    .transform((failures) => failures ?? []),
});

/**
 * `ci.failureReport`: completa cada check rojo de `pr.ci` con el detalle de su falla para el triage. La primera regla de
 * `ciRules.failureReport` del pack cuya regex calza con la descripción o la URL del check corre su comando (con
 * `$1`..`$9` de los grupos, entre comillas) y el final de lo que imprime se suma al texto del ítem, recortado para que
 * la lista quepa en el brief (`fitReports`). Sin regla que calce, o si el comando falla, el ítem sigue con lo que ya traía y una nota. Output del `ok`:
 * `items`, los mismos ítems completados.
 */
export function ciFailureReportAction(deps: PrFeedbackDeps): ActionDef<typeof FailureReportArgs> {
  const run = deps.runReport ?? runReportCommand;
  return {
    name: "ci.failureReport",
    args: FailureReportArgs,
    outcomes: ["ok"],
    effects: "local",
    run: (args, ctx) =>
      onPr(deps, args.pr, async ({ pack }): Promise<ActionResult> => {
        const rules = pack.ciRules?.failureReport ?? [];
        const entries: { item: (typeof args.failures)[number]; report?: { command: string; output: string } }[] = [];
        for (const item of args.failures) {
          const source = [item.description, item.url].filter(Boolean).join("\n");
          const rule = rules.map((r) => ({ r, m: source && new RegExp(r.match).exec(source) })).find((x) => x.m);
          if (!rule?.m) {
            entries.push({ item });
            continue;
          }
          const groups = rule.m;
          const command = rule.r.command.replace(/\$([1-9])/g, (_all, n: string) => shellQuote(groups[Number(n)] ?? ""));
          try {
            entries.push({ item, report: { command, output: (await run(command, ctx.signal)).trim() } });
          } catch (error) {
            entries.push({ item: { ...item, text: `${item.text}\n\nNo se pudo traer el detalle con \`${command}\`: ${error instanceof Error ? error.message : String(error)}` } });
          }
        }
        return { outcome: "ok", output: { items: fitReports(entries) } };
      }),
  };
}

export interface RequestDocsDeps extends PrFeedbackDeps {
  workspaces: Pick<Workspaces, "git" | "baseSha">;
}

const RequestDocsArgs = z.object({ pr: PrRef, ws: ApplyArgs.shape.ws });

/**
 * `review.requestDocs`: pide el docs review del pack (`reviewBot.docs.request`, tal cual, sin prefijo) si el PR toca
 * los archivos que el pack declara para su repo (`reviewBot.docs.paths`, contra `git diff` del worktree desde su base
 * vigente). Como `review.requestBot`, antes resuelve los threads resolubles que ya tienen respuesta. `none` sin docs
 * review en el pack, si el repo no está en `paths`, si el PR no toca esos archivos o si el docs review ya dio LGTM
 * sobre el head del PR: así el flujo no lo vuelve a pedir después de aprobado. Output del `ok`: `{ requestedAt, docs:
 * true }`, lo que espera `pr.botReview` con `docs`.
 */
export function reviewRequestDocsAction(deps: RequestDocsDeps): ActionDef<typeof RequestDocsArgs> {
  return {
    name: "review.requestDocs",
    args: RequestDocsArgs,
    outcomes: ["ok", "none"],
    effects: "remote",
    run: (args, ctx) =>
      onPr(deps, args.pr, async (target): Promise<ActionResult> => {
        const docs = target.pack.reviewBot?.docs;
        const globs = docs?.paths.filter((p) => p.repos.includes(args.pr.repo)).flatMap((p) => p.globs) ?? [];
        if (!docs || globs.length === 0) return { outcome: "none" };
        const base = deps.workspaces.baseSha(args.ws);
        const files = (await deps.workspaces.git(args.ws, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
        if (!files.some((file) => globs.some((glob) => matchesGlob(file, glob)))) return { outcome: "none" };
        const node = await fetchPr(target.client, { owner: target.owner, name: target.name }, target.number);
        const review = botOf(node, target.pack).docs;
        if (review?.state === "lgtm" && review.sha === node.headRefOid) return { outcome: "none" };
        const write = spaced(deps, ctx.signal);
        const requested = await ctx.once("requestDocs", async () => {
          await resolveAnswered(target, write);
          const comment = await postComment(target, docs.request.body, write);
          return { requestedAt: Date.parse(comment.created_at) };
        });
        return { outcome: "ok", output: { ...requested, docs: true } };
      }),
  };
}

const RequestBotArgs = z.object({ pr: PrRef });

/**
 * `review.requestBot`: le pide review al bot del pack con su comentario (`reviewBot.request`, tal cual,
 * sin prefijo). Sin bot en el pack, o sin pack, el outcome es `none`. Output del `ok`: `{ requestedAt }`,
 * en ms desde epoch según el reloj de GitHub, que es el de las reviews que `pr.botReview` compara. A un bot que
 * administra sus threads no se le comenta de nuevo si no hace falta (`planRequest`); `capped` si ya se le pidió el
 * máximo de rondas sobre este head.
 */
export function reviewRequestBotAction(deps: PrFeedbackDeps): ActionDef<typeof RequestBotArgs> {
  return {
    name: "review.requestBot",
    args: RequestBotArgs,
    outcomes: ["ok", "none"],
    effects: "remote",
    run: async (args, ctx: ActionCtx): Promise<ActionResult> => {
      const requested = await onPr(deps, args.pr, (target) => requestBot(deps, target, ctx, spaced(deps, ctx.signal)));
      return requested ? { outcome: "ok", output: requested } : { outcome: "none" };
    },
  };
}
