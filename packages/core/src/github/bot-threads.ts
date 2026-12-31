import type { BotFinding, PrState, ResolvedPack } from "@clanker/api";
import type { PrNode, RawContext, RawReview, RawThread } from "./pr-query";

// Lo que dicen las reviews y los threads del bot del pack. Es puro y genérico: cómo reconocer un veredicto
// (`reviewBot.verdict`) y las decisiones del bot en sus threads (`reviewBot.threads`) lo declara el pack.

export type ReviewBot = NonNullable<ResolvedPack["reviewBot"]>;

const timeOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) : -Infinity);
const latest = (times: (string | undefined)[]) => times.reduce((a, b) => (timeOf(b) > timeOf(a) ? b : a), undefined);

export function isLgtm(review: RawReview, lgtm: ReviewBot["lgtm"]): boolean {
  const states: string[] = Array.isArray(lgtm.reviewState) ? lgtm.reviewState : [lgtm.reviewState];
  return states.includes(review.state) && (lgtm.bodyMatch === undefined || new RegExp(lgtm.bodyMatch).test(review.body));
}

/** Los checks del bot en el head (`reviewBot.verdict.check`). */
function botChecks(node: PrNode, { verdict }: ReviewBot) {
  if (!verdict?.check || node.head.oid !== node.headRefOid) return [];
  const { name } = verdict.check;
  return node.head.contexts.flatMap((c) => (c.__typename === "CheckRun" && c.name === name ? [c] : []));
}

type CommitStatus = Extract<RawContext, { __typename: "StatusContext" }>;

/** GitHub GraphQL returns an app's bot login without the REST `[bot]` suffix. */
function statusFromBot(status: CommitStatus, bot: ReviewBot): boolean {
  const { creator } = status;
  return creator?.__typename === "Bot" && [creator.login, `${creator.login}[bot]`].some((login) => bot.logins.includes(login));
}

function reviewStatus(node: PrNode, bot: ReviewBot): CommitStatus | undefined {
  const check = bot.verdict?.check;
  if (!check || node.head.oid !== node.headRefOid) return undefined;
  const statuses = node.head.contexts.filter((c): c is CommitStatus =>
    c.__typename === "StatusContext" && c.context === `${check.name} #${node.number}` &&
    c.commit?.oid === node.headRefOid && Number.isFinite(timeOf(c.createdAt)) && statusFromBot(c, bot),
  );
  // The rollup reports the latest publication per context. Leave conflicting evidence unused.
  return statuses.length === 1 ? statuses[0] : undefined;
}

function legacyId(bot: ReviewBot, externalId: string | null | undefined): string | undefined {
  return externalId && bot.verdict?.check ? new RegExp(bot.verdict.check.id).exec(externalId)?.[1] : undefined;
}

type LegacyCheck = Extract<RawContext, { __typename: "CheckRun" }>;

function legacyForPr(node: PrNode, bot: ReviewBot, status: CommitStatus, check: LegacyCheck): boolean {
  const id = legacyId(bot, check.externalId);
  if (!id || !bot.verdict || check.name !== bot.verdict.check?.name) return false;
  if (status.targetUrl && status.targetUrl === check.detailsUrl) return true;
  const marker = new RegExp(bot.verdict.match);
  return node.reviews.some((r) => r.commit?.oid === node.headRefOid && isVerdictAuthor(r, bot) && marker.exec(r.body)?.[1] === id);
}

function newerLegacy(node: PrNode, bot: ReviewBot, status: CommitStatus) {
  return botChecks(node, bot)
    .filter((c) => legacyForPr(node, bot, status, c) && timeOf(c.completedAt ?? c.startedAt) > timeOf(status.createdAt))
    .sort((a, b) => timeOf(b.completedAt ?? b.startedAt) - timeOf(a.completedAt ?? a.startedAt))[0];
}

const pending = (status: CommitStatus) => status.state === "PENDING" || status.state === "EXPECTED";
const complete = (status: CommitStatus) =>
  status.state === "SUCCESS" && /^Review completed · \d+ findings(?: \([a-z_]+ \d+(?:, [a-z_]+ \d+)*\))?$/.test(status.description ?? "");
const partial = (status: CommitStatus) =>
  status.state === "SUCCESS" && status.description?.startsWith("Review completed · did not finish:");

function isVerdictAuthor(review: RawReview, bot: ReviewBot): boolean {
  return !!review.author && bot.logins.includes(review.author.login);
}

function commandTimes(node: PrNode, bot: ReviewBot, command: string): number[] {
  return node.comments.flatMap((c) => c.author && !bot.logins.includes(c.author.login) && c.body.trim() === command ? [timeOf(c.createdAt)] : []);
}

/** A docs request after the code status can explain a later otherwise indistinguishable LGTM. */
function requestedDocs(node: PrNode, bot: ReviewBot, review: RawReview, status: CommitStatus): boolean {
  if (!bot.docs) return false;
  const at = timeOf(review.submittedAt);
  const requested = Math.max(...commandTimes(node, bot, bot.docs.request.body).filter((t) => t <= at));
  return requested > timeOf(status.createdAt) && requested > Math.max(...commandTimes(node, bot, bot.request.body).filter((t) => t <= at));
}

/**
 * The per-PR commit status describes execution, and carries no review ID. Only associate a clean
 * completion with an unambiguous marked PR verdict. Reviews are posted before Dexter completes
 * the row. Docs may use the same author and marker; a competing verdict or docs request leaves
 * the association unknown. An explicit, later docs request does not invalidate a code result.
 */
function statusApproval(node: PrNode, bot: ReviewBot, status: CommitStatus): RawReview | undefined {
  if (!complete(status) || !bot.verdict) return undefined;
  const at = timeOf(status.createdAt);
  const docs = bot.docs && new RegExp(bot.docs.reviewMatch);
  const marker = new RegExp(bot.verdict.match);
  const checks = botChecks(node, bot);
  const since = Math.max(
    timeOf(node.head.committedDate),
    ...commandTimes(node, bot, bot.request.body).filter((t) => t <= at),
    ...checks.filter((c) => legacyForPr(node, bot, status, c)).map((c) => timeOf(c.completedAt)),
  );
  // An older docs request can still be in flight. It cannot corroborate a code approval.
  if (bot.docs && commandTimes(node, bot, bot.docs.request.body).some((t) => t >= timeOf(node.head.committedDate) && t <= at)) return undefined;
  const candidates = node.reviews.flatMap((r) => {
    const submitted = timeOf(r.submittedAt);
    const id = marker.exec(r.body)?.[1];
    return id && r.commit?.oid === node.headRefOid && isVerdictAuthor(r, bot) && r.state !== "PENDING" &&
      Number.isFinite(submitted) && submitted >= since && !docs?.test(r.body) ? [{ review: r, id, submitted }] : [];
  }).sort((a, b) => a.submitted - b.submitted);
  const original = candidates.filter((c) => c.submitted <= at).at(-1);
  if (!original || candidates.some((c) => c.id !== original.id && !requestedDocs(node, bot, c.review, status))) return undefined;
  // Dexter can later post an APPROVED review with the same marker when GitHub allows it.
  const last = candidates.filter((c) => c.id === original.id).at(-1)!;
  const { lgtm } = bot;
  const prefix = lgtm.bodyMatch === undefined ? undefined : new RegExp(`^(?:${lgtm.bodyMatch})`);
  const incomplete = bot.verdict.incomplete === undefined ? undefined : new RegExp(bot.verdict.incomplete);
  const approves = (r: RawReview) => r.state !== "DISMISSED" && prefix?.test(r.body.trimStart()) && !incomplete?.test(r.body) && isLgtm(r, lgtm);
  return approves(original.review) && approves(last.review) ? last.review : undefined;
}

/**
 * De qué review es un resultado del bot: la de código o la de docs; `undefined` si no es un resultado (la review que
 * GitHub crea por cada respuesta del bot en un thread) o el origen es ambiguo. La review de docs puede publicar
 * el mismo LGTM que la de código, pero no deja check ni el status por PR del código.
 */
function kindOf(node: PrNode, bot: ReviewBot, review: RawReview, status: CommitStatus | undefined, approval?: RawReview): "code" | "docs" | undefined {
  if (!isVerdictAuthor(review, bot)) return undefined;
  const verdict = bot.verdict && new RegExp(bot.verdict.match).exec(review.body);
  if (bot.verdict && !verdict) return undefined;
  if (bot.docs && new RegExp(bot.docs.reviewMatch).test(review.body)) return "docs";
  if (bot.verdict?.check && review.commit?.oid === node.headRefOid && isLgtm(review, bot.lgtm)) {
    const id = verdict?.[1];
    const known = id !== undefined && botChecks(node, bot).some((c) => legacyId(bot, c.externalId) === id);
    if (status) {
      if (known || approval === review) return "code";
      return requestedDocs(node, bot, review, status) ? "docs" : undefined;
    }
    if (!known) return bot.docs && "docs"; // Legacy producers only publish the code CheckRun.
  }
  return "code";
}

/** Los resultados del bot por tipo de review, del más antiguo al más nuevo. */
export function botResults(node: PrNode, bot: ReviewBot): { code: RawReview[]; docs: RawReview[] } {
  const results = { code: [] as RawReview[], docs: [] as RawReview[] };
  const status = reviewStatus(node, bot);
  const legacy = status && newerLegacy(node, bot, status);
  const current = legacy ? undefined : status;
  const approval = current && statusApproval(node, bot, current);
  const reviews = node.reviews
    .filter((r) => isVerdictAuthor(r, bot) && r.state !== "PENDING" && r.state !== "DISMISSED")
    .sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""));
  for (const review of reviews) {
    const kind = kindOf(node, bot, review, status, approval);
    if (kind) results[kind].push(review);
  }
  // A newer status can supersede a legacy LGTM on the same SHA without publishing a new review.
  const last = results.code.at(-1);
  if (status && last && last.commit?.oid === node.headRefOid && isLgtm(last, bot.lgtm) && last !== approval) {
    const id = bot.verdict && new RegExp(bot.verdict.match).exec(last.body)?.[1];
    if (!legacy || legacy.status !== "COMPLETED" || legacy.conclusion !== "SUCCESS" || legacyId(bot, legacy.externalId) !== id) {
      results.code.length = 0;
    }
  }
  return results;
}

function runningReview(node: PrNode, bot: ReviewBot): LegacyCheck | CommitStatus | undefined {
  const status = reviewStatus(node, bot);
  if (status) {
    const newer = newerLegacy(node, bot, status);
    if (!newer) return pending(status) ? status : undefined;
    return newer.status !== "COMPLETED" ? newer : undefined;
  }
  return botChecks(node, bot).find((c) => c.status !== "COMPLETED");
}

/** When a code review execution failed (status publication time if it was a commit status). */
export function botFailureAt(node: PrNode, bot: ReviewBot): string | undefined {
  const status = reviewStatus(node, bot);
  if (status) {
    const newer = newerLegacy(node, bot, status);
    if (!newer) {
      return status.state === "FAILURE" || status.state === "ERROR" || partial(status) ? status.createdAt : undefined;
    }
    return newer.conclusion === "FAILURE" ? newer.completedAt ?? newer.startedAt ?? undefined : undefined;
  }
  const matches = node.head.oid === node.headRefOid
    ? node.head.contexts.filter((c): c is LegacyCheck => c.__typename === "CheckRun" && c.name === bot.request.body) : [];
  const [check] = matches;
  return matches.length === 1 && check?.status === "COMPLETED" && check.conclusion === "FAILURE" ? check.startedAt ?? undefined : undefined;
}

/** Only the current execution of this PR counts as CI during the migration. Required checks still count. */
export function relevantReviewContext(node: PrNode, bot: ReviewBot): (context: RawContext) => boolean {
  const name = bot.verdict?.check?.name;
  if (!name || node.head.oid !== node.headRefOid) return () => true;
  const status = reviewStatus(node, bot);
  const newer = status && newerLegacy(node, bot, status);
  return (context) => {
    if (context.isRequired) return true;
    if (context.__typename === "StatusContext") {
      if (context === status) return !newer;
      const prefix = `${name} #`;
      return !(context.context.startsWith(prefix) && /^\d+$/.test(context.context.slice(prefix.length)) &&
        context.context !== `${name} #${node.number}` && statusFromBot(context, bot));
    }
    return !status || !legacyForPr(node, bot, status, context) || context === newer;
  };
}

export const isBotThread = (thread: RawThread, bot: ReviewBot) => {
  const author = thread.comments.nodes[0]?.author;
  return !!author && bot.logins.includes(author.login);
};

/** Un thread que dejó la review de docs: el bot no decide sobre él, se responde y se resuelve como los demás. */
export function isDocsThread(node: PrNode, bot: ReviewBot, thread: RawThread): boolean {
  if (!bot.docs) return false;
  const from = thread.comments.nodes[0]?.pullRequestReview?.fullDatabaseId;
  const review = from && node.reviews.find((r) => r.fullDatabaseId === from);
  return !!review && kindOf(node, bot, review, reviewStatus(node, bot)) === "docs";
}

/**
 * En qué está un thread que administra el bot: `new` sin respuesta, `awaiting` con la última palabra nuestra,
 * `insisted` si lo último que decidió el bot es dejarlo abierto, `closed` si aceptó el arreglo o el descarte (aunque
 * todavía no lo haya resuelto). Un aviso del bot que no es una decisión no cambia el estado.
 */
export interface ThreadReading {
  thread: RawThread;
  state: "new" | "awaiting" | "insisted" | "closed";
  /** Cuántas veces el bot decidió dejarlo abierto. */
  insisted: number;
  /** La última decisión del bot y la última respuesta que no es suya (ISO). */
  decidedAt?: string;
  repliedAt?: string;
}

function readThread(thread: RawThread, bot: ReviewBot, decisions: NonNullable<ReviewBot["threads"]>["decisions"]): ThreadReading {
  const reading: ThreadReading = { thread, state: "new", insisted: 0 };
  const open = new RegExp(decisions.open);
  const closed = [new RegExp(decisions.fixed), new RegExp(decisions.declined)];
  for (const comment of thread.comments.nodes.slice(1)) {
    if (!comment.author || !bot.logins.includes(comment.author.login)) {
      reading.state = "awaiting";
      reading.repliedAt = comment.createdAt;
    } else if (open.test(comment.body)) {
      reading.state = "insisted";
      reading.insisted++;
      reading.decidedAt = comment.createdAt;
    } else if (closed.some((pattern) => pattern.test(comment.body))) {
      reading.state = "closed";
      reading.decidedAt = comment.createdAt;
    }
  }
  return reading;
}

/** Lo que se sabe de los threads de código del bot; `undefined` si el pack no declara `reviewBot.threads`. */
export interface ManagedThreads {
  threads: ThreadReading[];
  /** Threads que el bot demostró no administrar en este PR: los resuelve quien los responde. */
  legacy: ThreadReading[];
}

export function readManaged(node: PrNode, bot: ReviewBot): ManagedThreads | undefined {
  if (!bot.threads) return undefined;
  const { decisions } = bot.threads;
  const threads = node.reviewThreads.filter((t) => isBotThread(t, bot) && !isDocsThread(node, bot, t)).map((t) => readThread(t, bot, decisions));
  // Una sola prueba en el PR basta: el bot decidió en un thread, resolvió uno, o reaccionó a una respuesta.
  const proven = threads.some(
    ({ thread, decidedAt }) =>
      decidedAt !== undefined ||
      (thread.resolvedBy && bot.logins.includes(thread.resolvedBy.login)) ||
      thread.comments.nodes.slice(1).some((c) => c.reactionGroups?.some((g) => g.content === "EYES" && g.createdAt)),
  );
  const verdictAt = timeOf(botResults(node, bot).code.at(-1)?.submittedAt);
  const legacy = proven ? [] : threads.filter((t) => !t.thread.isResolved && t.state === "awaiting" && verdictAt > timeOf(t.repliedAt));
  return { threads, legacy };
}

const withoutMarks = (body: string) => body.replace(/<!--[\s\S]*?-->/g, "").trim();

/** Un thread como hallazgo; con respuestas trae la conversación entera y cuántas veces insistió el bot. */
function managedFinding({ thread, insisted }: ThreadReading): BotFinding {
  const [first, ...replies] = thread.comments.nodes;
  return {
    id: first!.fullDatabaseId,
    ...(first!.path && { path: first!.path }),
    ...(first!.line != null && { line: first!.line }),
    text: first!.body,
    ...(replies.length > 0 && { conversation: replies.map((c) => ({ author: c.author?.login ?? "?", text: withoutMarks(c.body) })) }),
    ...(insisted > 0 && { insisted }),
  };
}

/** Los hallazgos sobre los que hay que actuar: los nuevos y los que el bot insiste, no los que esperan su respuesta. */
export function managedFindings({ threads }: ManagedThreads, review: RawReview): BotFinding[] {
  const open = threads.filter((t) => !t.thread.isResolved);
  if (open.length > 0) return open.filter((t) => t.state === "new" || t.state === "insisted").map(managedFinding);
  const text = withoutMarks(review.body);
  return text ? [{ id: `review-${review.fullDatabaseId}`, text }] : [];
}

/** `PrState.bot.followUp`: en qué va el seguimiento del bot sobre sus threads. */
export function followUpOf(node: PrNode, bot: ReviewBot): PrState["bot"]["followUp"] {
  const managed = readManaged(node, bot);
  if (!managed || !bot.threads) return undefined;
  const { maxInsisted, waitSec } = bot.threads;
  const id = ({ thread }: ThreadReading) => thread.comments.nodes[0]!.fullDatabaseId;
  const open = managed.threads.filter((t) => !t.thread.isResolved);
  const awaiting = open.filter((t) => t.state === "awaiting");
  const lastReplyAt = latest(awaiting.map((t) => t.repliedAt));
  const lastDecisionAt = latest(managed.threads.map((t) => t.decidedAt));
  return {
    running: runningReview(node, bot) !== undefined,
    awaiting: awaiting.map(id),
    legacy: managed.legacy.map(id),
    stuck: open.filter((t) => t.state === "insisted" && t.insisted >= maxInsisted).map(id),
    waitSec,
    ...(lastReplyAt && { lastReplyAt }),
    ...(lastDecisionAt && { lastDecisionAt }),
  };
}

/** Cuánto vale un pedido ya hecho antes de darlo por perdido. */
const RECENT_REQUEST_MS = 5 * 60_000;

export type RequestPlan =
  /** Comentar el comando del bot. */
  | { type: "post" }
  /** No comentar: basta esperar un resultado posterior a `requestedAt` (ms). `capped`: ya se pidió el máximo sobre este head. `followUp`: falta su decisión sobre respuestas que evalúa sin otra ronda. */
  | { type: "wait"; requestedAt: number; capped?: true; followUp?: true };

/**
 * Si hace falta pedir otra ronda a un bot que administra sus threads. No, con una ronda en curso o recién pedida, ni si
 * el último resultado es del head y nada cambió después, o solo hay respuestas que el bot todavía puede contestar. Sin `reviewBot.threads` siempre se pide.
 */
export function planRequest(node: PrNode, bot: ReviewBot, { failedAt, now }: { failedAt?: string; now: number }): RequestPlan {
  const managed = readManaged(node, bot);
  if (!managed || !bot.threads) return { type: "post" };
  const verdict = botResults(node, bot).code.at(-1);
  const verdictAt = timeOf(verdict?.submittedAt);
  const requests = node.comments.filter(
    (c) => c.body.trim() === bot.request.body && !(c.author && bot.logins.includes(c.author.login)) && timeOf(c.createdAt) >= timeOf(node.head.committedDate),
  );
  const last = requests.at(-1);
  const lastAt = timeOf(last?.createdAt);

  const running = runningReview(node, bot);
  if (running) {
    const since = running.__typename === "StatusContext"
      ? Math.min(timeOf(running.createdAt) - 1, last ? lastAt : Infinity)
      : running.startedAt ? timeOf(running.startedAt) - 1 : Math.max(verdictAt, lastAt);
    return { type: "wait", requestedAt: Number.isFinite(since) ? since : 0 };
  }
  if (last && now - lastAt < RECENT_REQUEST_MS && verdictAt <= lastAt && timeOf(failedAt) <= lastAt) return { type: "wait", requestedAt: lastAt };

  const incomplete = !!verdict && bot.verdict?.incomplete !== undefined && new RegExp(bot.verdict.incomplete).test(verdict.body);
  const reviewed = verdict?.commit?.oid === node.headRefOid && !incomplete && timeOf(failedAt) <= verdictAt && lastAt <= verdictAt;
  const awaiting = managed.threads.filter((t) => !t.thread.isResolved && t.state === "awaiting");
  if (reviewed && awaiting.length === 0 && managed.threads.every((t) => Math.max(timeOf(t.repliedAt), timeOf(t.decidedAt)) <= verdictAt)) {
    return { type: "wait", requestedAt: verdictAt - 1 };
  }
  const replies = awaiting.map((t) => timeOf(t.repliedAt));
  if (reviewed && replies.length > 0 && managed.legacy.length === 0 && now - Math.max(...replies) < bot.threads.waitSec * 1000) {
    return { type: "wait", requestedAt: Math.min(...replies) - 1, followUp: true };
  }
  if (last && requests.length >= bot.threads.maxRequestsPerHead) return { type: "wait", requestedAt: lastAt, capped: true };
  return { type: "post" };
}
