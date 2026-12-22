import type { BotFinding, MergeStrategy, PrState, ReviewerState, ResolvedPack } from "@clanker/api";
import { botResults, followUpOf, isDocsThread, isLgtm, managedFindings, readManaged, type ReviewBot } from "./bot-threads";
import { evaluateMerge, GITHUB_BUTTON } from "./merge-strategy";
import type { Actor, PrNode, RawContext, RawReview, RawThread } from "./pr-query";

export interface PrStateContext {
  /** Lo que el pack decide (`packs.packFor`); sin pack son los defaults neutros. */
  pack: ResolvedPack;
  /** Login de la cuenta conectada: lo que ella escribió no es un humano esperando respuesta. */
  viewer: string;
  /** El usuario marcó este PR como "no mergear nunca" (`pull_requests.hold`). */
  hold?: boolean;
  /** Si la estrategia de merge del pack aplica al repo (`appliesWhen`). Donde no, se mergea con el botón de GitHub. */
  mergeApplies?: boolean;
}

/** Largo máximo del extracto de un comentario o review en `talk`. */
export const EXCERPT_MAX_CHARS = 200;

const DEFAULT_OK_STATES = ["SUCCESS", "SKIPPED", "NEUTRAL"];

/**
 * El estado normalizado de un PR. Es puro: todo lo que depende de la organización sale del pack, y sin
 * pack no hay bot, ni señales, ni reglas de CI propias.
 */
export function buildPrState(node: PrNode, { pack, viewer, hold = false, mergeApplies = true }: PrStateContext): PrState {
  const isHuman = humanTest(pack);

  const state: Omit<PrState, "merge"> = {
    key: `${node.repo.name}#${node.number}`,
    title: node.title,
    url: node.url,
    updatedAt: node.updatedAt,
    additions: node.additions,
    deletions: node.deletions,
    comments: node.commentCount,
    state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : node.isDraft ? "draft" : "open",
    headRef: node.headRefName,
    headSha: node.headRefOid,
    baseRef: node.baseRefName,
    baseIsDefault: node.baseRefName === node.repo.defaultBranch,
    mergeable: mergeableOf(node),
    ...(node.mergeCommit && { mergeCommitSha: node.mergeCommit.oid }),
    reviewDecision: node.reviewDecision?.toLowerCase() as PrState["reviewDecision"] ?? "none",
    reviewers: reviewersOf(node, isHuman),
    approvers: approversOf(node, isHuman, viewer),
    bot: { ...botOf(node, pack), ...failedBotCheck(node, pack) },
    ci: ciOf(node, pack),
    threads: threadsOf(node, pack, isHuman, viewer),
    talk: talkOf(node, pack, isHuman, viewer),
    labels: node.labels,
    signals: signalsOf(node, pack),
    hold,
  };

  // Donde la estrategia del pack no aplica (un repo sin merge-queue) `/merge` no significa nada: el botón de GitHub.
  const strategy = mergeApplies ? pack.mergeStrategy : undefined;
  const merge = evaluateMerge(
    { ...state, defaultBranch: node.repo.defaultBranch ?? "main", queue: queueOf(node, strategy, viewer) },
    strategy ?? GITHUB_BUTTON,
  );
  return { ...state, merge: { via: strategy ? "comment" : "button", ...(strategy && { command: strategy.command }), ...merge } };
}

function mergeableOf(node: PrNode): PrState["mergeable"] {
  if (node.mergeable === "CONFLICTING") return "conflict";
  if (node.mergeable === "UNKNOWN") return "unknown";
  return node.mergeStateStatus === "BEHIND" ? "behind" : "clean";
}

type IsHuman = (actor: Actor | null) => actor is Actor;

/** Un humano no es un bot de GitHub, ni una cuenta que el pack ignora, ni el bot de review del pack. */
export function humanTest(pack: ResolvedPack): IsHuman {
  const botLogins = new Set(pack.reviewBot?.logins);
  const ignore = pack.actors.ignore === undefined ? undefined : new RegExp(pack.actors.ignore);
  return (actor): actor is Actor => !!actor && actor.__typename !== "Bot" && !botLogins.has(actor.login) && !ignore?.test(actor.login);
}

const byTime = (time: string | null | undefined) => time ?? "";

/**
 * El último estado de cada revisor humano. Una review descartada lo borra, un comentario posterior no
 * le quita la aprobación y una review pedida de nuevo vuelve a `pending`.
 */
function reviewersOf(node: PrNode, isHuman: IsHuman): ReviewerState[] {
  const byLogin = new Map<string, ReviewerState>();
  const reviews = [...node.reviews].sort((a, b) => byTime(a.submittedAt).localeCompare(byTime(b.submittedAt)));
  for (const review of reviews) {
    const author = review.author;
    if (!isHuman(author) || author.login === node.author?.login) continue;
    if (review.state === "DISMISSED") {
      byLogin.delete(author.login);
      continue;
    }
    if (review.state === "PENDING") continue;
    const state = review.state === "APPROVED" ? "approved" : review.state === "CHANGES_REQUESTED" ? "changes_requested" : "commented";
    if (state === "commented" && byLogin.get(author.login)?.state === "approved") continue;
    byLogin.set(author.login, { login: author.login, avatarUrl: author.avatarUrl ?? null, state });
  }
  for (const requested of node.requestedReviewers) {
    if (!isHuman(requested) || requested.login === node.author?.login) continue;
    byLogin.set(requested.login, { login: requested.login, avatarUrl: requested.avatarUrl ?? null, state: "pending" });
  }
  return [...byLogin.values()];
}

/**
 * Los humanos cuya última review que opina es una aprobación (`latestOpinionatedReviews` del vigilante): un
 * comentario no la cambia, pedir cambios o descartarla sí. La cuenta conectada nunca cuenta.
 */
function approversOf(node: PrNode, isHuman: IsHuman, viewer: string): string[] {
  const approved = new Map<string, boolean>();
  const reviews = [...node.reviews].sort((a, b) => byTime(a.submittedAt).localeCompare(byTime(b.submittedAt)));
  for (const { author, state } of reviews) {
    if (!isHuman(author) || author.login === viewer) continue;
    if (state === "APPROVED") approved.set(author.login, true);
    else if (state === "CHANGES_REQUESTED" || state === "DISMISSED") approved.set(author.login, false);
  }
  return [...approved].flatMap(([login, yes]) => (yes ? [login] : [])).sort();
}

// Solo asociamos un check inequívoco con el nombre exacto del comando del pack.
export function failedBotCheck(node: PrNode, { reviewBot }: ResolvedPack): { failedCheckStartedAt?: string } {
  if (!reviewBot || node.head.oid !== node.headRefOid) return {};
  const matches = node.head.contexts.filter((c) => c.__typename === "CheckRun" && c.name === reviewBot.request.body);
  const check = matches[0];
  if (matches.length !== 1 || check?.__typename !== "CheckRun" || check.status !== "COMPLETED" || check.conclusion !== "FAILURE") return {};
  return check.startedAt ? { failedCheckStartedAt: check.startedAt } : {};
}

type BotReview = Pick<PrState["bot"], "state" | "sha" | "reviewId" | "at" | "findings">;

/**
 * El code review en `bot` y, si el pack declara `reviewBot.docs`, el docs review en `bot.docs`. Con `reviewBot.verdict`
 * solo cuentan las reviews que son un resultado, y con `reviewBot.threads` `followUp` dice qué espera al bot.
 */
export function botOf(node: PrNode, { reviewBot }: ResolvedPack): PrState["bot"] {
  if (!reviewBot) return { state: "none", findings: [] };
  const { code, docs } = botResults(node, reviewBot);
  const managed = readManaged(node, reviewBot);
  const last = code.at(-1);
  const incomplete = last && reviewBot.verdict?.incomplete !== undefined && new RegExp(reviewBot.verdict.incomplete).test(last.body);
  const followUp = followUpOf(node, reviewBot);
  const findingsIn = (review: RawReview, isDocs: boolean) => {
    // El cuerpo de un resultado a medias solo dice que se pida de nuevo.
    if (incomplete && !isDocs) return (managed ? managedFindings(managed, review) : findingsOf(node.reviewThreads, reviewBot.logins, review)).filter((f) => f.id !== `review-${review.fullDatabaseId}`);
    if (managed && !isDocs) return managedFindings(managed, review);
    const threads = managed ? node.reviewThreads.filter((t) => isDocsThread(node, reviewBot, t)) : node.reviewThreads;
    return findingsOf(threads, reviewBot.logins, review);
  };
  return {
    ...reviewOf(node, reviewBot.lgtm, last, (review) => findingsIn(review, false)),
    ...(reviewBot.docs && { docs: reviewOf(node, reviewBot.docs.lgtm, docs.at(-1), (review) => findingsIn(review, true)) }),
    ...(incomplete && { incomplete }),
    ...(followUp && { followUp }),
  };
}

function reviewOf(node: PrNode, lgtm: ReviewBot["lgtm"], last: RawReview | undefined, findingsIn: (review: RawReview) => BotFinding[]): BotReview {
  if (!last) return { state: "none", findings: [] };
  const sha = last.commit?.oid;
  const review = { ...(sha && { sha }), reviewId: Number(last.fullDatabaseId), ...(last.submittedAt && { at: last.submittedAt }) };
  if (!isLgtm(last, lgtm)) return { state: "findings", ...review, findings: findingsIn(last) };
  // Un LGTM de un commit anterior no vale para el head de hoy: es como si el bot no hubiera revisado.
  if (lgtm.sameSha && sha !== node.headRefOid) return { state: "none", findings: [] };
  return { state: "lgtm", ...review, findings: [] };
}

/** Los threads del bot sin resolver; si no hay, la review misma (un cuerpo sin threads también pide algo). */
function findingsOf(threads: RawThread[], botLogins: string[], review: RawReview): BotFinding[] {
  const open = threads.flatMap((thread): BotFinding[] => {
    const first = thread.comments.nodes[0];
    if (thread.isResolved || !first?.author || !botLogins.includes(first.author.login)) return [];
    return [{ id: first.fullDatabaseId, ...(first.path && { path: first.path }), ...(first.line != null && { line: first.line }), text: first.body }];
  });
  if (open.length > 0) return open;
  return [{ id: `review-${review.fullDatabaseId}`, text: review.body.trim() || "El bot no aprobó y no dejó comentarios." }];
}

type CheckState = "SUCCESS" | "SKIPPED" | "NEUTRAL" | "FAILURE" | "ERROR" | "PENDING";

interface Check {
  name: string;
  state: CheckState;
  required: boolean;
  detail: CiFailureDetail;
}

type CiFailureDetail = NonNullable<PrState["ci"]["details"]>[string];

/** Lo que el check dice de su falla, sin los campos vacíos. */
function detailOf(description: string | null | undefined, url: string | null | undefined): CiFailureDetail {
  return { ...(description?.trim() && { description: description.trim() }), ...(url && { url }) };
}

function checkOf(context: RawContext): Check {
  if (context.__typename === "StatusContext") {
    return {
      name: context.context,
      state: context.state === "EXPECTED" ? "PENDING" : context.state,
      required: context.isRequired,
      detail: detailOf(context.description, context.targetUrl),
    };
  }
  const { conclusion } = context;
  // Un check completo sin conclusión no es verde: no sabemos cómo terminó.
  const state: CheckState =
    context.status !== "COMPLETED"
      ? "PENDING"
      : conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED"
        ? conclusion
        : "FAILURE";
  const description = [context.title, context.summary].filter((t): t is string => Boolean(t?.trim())).join("\n");
  return { name: context.name, state, required: context.isRequired, detail: detailOf(description, context.detailsUrl) };
}

/**
 * Con `ciRules` del pack cuentan todos los checks menos `ignoreChecks`; sin ellas, solo los checks
 * requeridos de la branch protection. Rojo gana sobre pendiente.
 */
function ciOf(node: PrNode, { ciRules }: ResolvedPack): PrState["ci"] {
  const checks = node.head.contexts.map(checkOf);
  const ignored = new Set(ciRules?.ignoreChecks);
  const counted = ciRules ? checks.filter((c) => !ignored.has(c.name)) : checks.filter((c) => c.required);
  const ok = new Set<string>(ciRules?.okStates ?? DEFAULT_OK_STATES);

  const notOk = counted.filter((c) => !ok.has(c.state));
  const red = notOk.filter((c) => c.state !== "PENDING");
  const failing = red.map((c) => c.name);
  const state = counted.length === 0 ? "none" : failing.length > 0 ? "red" : notOk.length > 0 ? "pending" : "green";
  const flaky = new Set(ciRules?.knownFlaky);
  const details = Object.fromEntries(red.filter((c) => Object.keys(c.detail).length > 0).map((c) => [c.name, c.detail]));
  return {
    state,
    sha: node.head.oid,
    failing,
    flaky: failing.filter((name) => flaky.has(name)),
    ...(Object.keys(details).length > 0 && { details }),
  };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Si la cuenta conectada ya comentó el comando de merge (un comentario que es solo ese texto, comparado
 * literal): en cola, o fallida si el check de la cola (`queueCheck`, merge-queue) quedó en FAILURE o ERROR.
 */
function queueOf(node: PrNode, strategy: MergeStrategy | undefined, viewer: string): PrState["merge"]["queue"] {
  if (!strategy) return null;
  const command = new RegExp(`^\\s*${escapeRegExp(strategy.command)}\\s*$`);
  if (!node.comments.some((c) => c.author?.login === viewer && command.test(c.body))) return null;
  const queueCheck = node.head.contexts.find((c) => (c.__typename === "StatusContext" ? c.context : c.name) === strategy.queueCheck);
  const state = queueCheck && (queueCheck.__typename === "StatusContext" ? queueCheck.state : (queueCheck.conclusion ?? queueCheck.status));
  return state === "FAILURE" || state === "ERROR" ? "failed" : "queued";
}

/**
 * Cada thread es de quien escribe su primer comentario: council si lleva el prefijo del pack, bot si es
 * el bot de review, humano si no es ni un bot ni la cuenta conectada. Lo demás no se cuenta. Un thread de
 * council está abierto hasta que se resuelve o lo responde un comentario con el `commentPrefix` del
 * pack: el agente lo responde pero no lo resuelve (como `clanker-loop watch`).
 */
function threadsOf(node: PrNode, pack: ResolvedPack, isHuman: IsHuman, viewer: string): PrState["threads"] {
  const prefix = pack.conventions.councilPrefix;
  const threads: PrState["threads"] = { unresolved: 0, humanOpen: 0, humanResolved: 0, botOpen: 0, councilOpen: [], councilEver: false };
  for (const thread of node.reviewThreads) {
    if (!thread.isResolved) threads.unresolved++;
    const first = thread.comments.nodes[0];
    if (!first) continue;
    const login = first.author?.login;
    if (prefix && first.body.startsWith(prefix)) {
      threads.councilEver = true;
      if (!thread.isResolved && !answered(thread, pack.conventions.commentPrefix)) {
        threads.councilOpen.push(Number(first.fullDatabaseId));
      }
    } else if (login && (pack.reviewBot?.logins.includes(login) || pack.reviewBot?.resolvableAuthors?.includes(login))) {
      // Los bots cuyos threads el pack deja resolver (p. ej. un bot de cobertura) tampoco son de una persona.
      if (!thread.isResolved) threads.botOpen++;
    } else if (isHuman(first.author) && login !== viewer) {
      if (thread.isResolved) threads.humanResolved++;
      else threads.humanOpen++;
    }
  }
  return threads;
}

/** Alguna respuesta del thread (no su primer comentario) lleva el prefijo de comentarios del pack. */
export function answered(thread: RawThread, prefix: string | undefined): boolean {
  return prefix !== undefined && thread.comments.nodes.slice(1).some((reply) => reply.body.startsWith(prefix));
}

/**
 * Lo que dijeron los humanos: una review que pide cambios, o
 * con texto que no es un "LGTM" solo (`silentReviewBody`, sin distinguir mayúsculas), de cualquier
 * estado menos las sin enviar (una descartada con texto sigue contando), cada comentario de la
 * conversación y el primer comentario de cada thread sin resolver (sus respuestas no). Un texto de solo
 * espacios es texto. Lo que lleva el prefijo del council no cuenta, sea de quien sea: es la review del
 * council, no un humano esperando respuesta.
 */
function talkOf(node: PrNode, pack: ResolvedPack, isHuman: IsHuman, viewer: string): PrState["talk"] {
  const silent = pack.actors.silentReviewBody === undefined ? undefined : new RegExp(pack.actors.silentReviewBody, "i");
  const council = pack.conventions.councilPrefix;
  const talk: PrState["talk"] = [];
  for (const review of node.reviews) {
    const { author, state, body } = review;
    if (!isHuman(author) || author.login === viewer || !review.submittedAt || state === "PENDING") continue;
    if (council && body.startsWith(council)) continue;
    if (state === "CHANGES_REQUESTED") {
      talk.push({ kind: "changes", author: author.login, at: review.submittedAt, excerpt: excerptOf(body) });
    } else if (body !== "" && !silent?.test(body)) {
      talk.push({ kind: "review", author: author.login, at: review.submittedAt, excerpt: excerptOf(body) });
    }
  }
  for (const comment of node.comments) {
    if (!isHuman(comment.author) || comment.author.login === viewer || (council && comment.body.startsWith(council))) continue;
    talk.push({ kind: "comment", author: comment.author.login, at: comment.createdAt, excerpt: excerptOf(comment.body) });
  }
  for (const { isResolved, comments } of node.reviewThreads) {
    const first = comments.nodes[0];
    if (isResolved || !first || !isHuman(first.author) || first.author.login === viewer || (council && first.body.startsWith(council))) continue;
    talk.push({ kind: "comment", author: first.author.login, at: first.createdAt, excerpt: excerptOf(first.body) });
  }
  return talk.sort((a, b) => a.at.localeCompare(b.at));
}

function excerptOf(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  return text.length > EXCERPT_MAX_CHARS ? `${text.slice(0, EXCERPT_MAX_CHARS - 1)}…` : text;
}

/** El primer label que calza con una señal da su nivel (en minúsculas, con los alias del pack). */
function signalsOf(node: PrNode, { signals }: ResolvedPack): PrState["signals"] {
  const out: PrState["signals"] = {};
  for (const signal of signals) {
    const match = new RegExp(signal.match, signal.flags);
    for (const label of node.labels) {
      const found = match.exec(label.name.trim());
      if (!found) continue;
      const raw = (found[1] ?? found[0]).toLowerCase();
      const level = signal.alias?.[raw] ?? raw;
      if (Object.hasOwn(signal.levels, level)) {
        out[signal.id] = level;
        break;
      }
    }
  }
  return out;
}
