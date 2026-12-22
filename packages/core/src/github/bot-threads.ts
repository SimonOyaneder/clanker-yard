import type { BotFinding, PrState, ResolvedPack } from "@clanker/api";
import type { PrNode, RawReview, RawThread } from "./pr-query";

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

/**
 * De qué review es un resultado del bot: la de código o la de docs; `undefined` si no es un resultado (la review que
 * GitHub crea por cada respuesta del bot en un thread). Un LGTM sobre el head solo es de código si su id es el de un
 * check del bot: la review de docs puede publicar el mismo texto y no deja check.
 */
function kindOf(node: PrNode, bot: ReviewBot, review: RawReview): "code" | "docs" | undefined {
  const verdict = bot.verdict && new RegExp(bot.verdict.match).exec(review.body);
  if (bot.verdict && !verdict) return undefined;
  if (bot.docs && new RegExp(bot.docs.reviewMatch).test(review.body)) return "docs";
  if (bot.verdict?.check && review.commit?.oid === node.headRefOid && isLgtm(review, bot.lgtm)) {
    const id = new RegExp(bot.verdict.check.id);
    const known = botChecks(node, bot).some((c) => c.externalId && id.exec(c.externalId)?.[1] === verdict?.[1]);
    if (!known) return bot.docs && "docs";
  }
  return "code";
}

/** Los resultados del bot por tipo de review, del más antiguo al más nuevo. */
export function botResults(node: PrNode, bot: ReviewBot): { code: RawReview[]; docs: RawReview[] } {
  const results = { code: [] as RawReview[], docs: [] as RawReview[] };
  const reviews = node.reviews
    .filter((r) => r.author && bot.logins.includes(r.author.login) && r.state !== "PENDING" && r.state !== "DISMISSED")
    .sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""));
  for (const review of reviews) {
    const kind = kindOf(node, bot, review);
    if (kind) results[kind].push(review);
  }
  return results;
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
  return !!review && kindOf(node, bot, review) === "docs";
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
    running: botChecks(node, bot).some((c) => c.status !== "COMPLETED"),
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

  const running = botChecks(node, bot).find((c) => c.status !== "COMPLETED");
  if (running) {
    const since = running.startedAt ? Date.parse(running.startedAt) - 1 : Math.max(verdictAt, lastAt);
    return { type: "wait", requestedAt: Number.isFinite(since) ? since : 0 };
  }
  if (last && now - lastAt < RECENT_REQUEST_MS && verdictAt <= lastAt && timeOf(failedAt) <= lastAt) return { type: "wait", requestedAt: lastAt };

  const incomplete = !!verdict && bot.verdict?.incomplete !== undefined && new RegExp(bot.verdict.incomplete).test(verdict.body);
  const reviewed = verdict?.commit?.oid === node.headRefOid && !incomplete && timeOf(failedAt) <= verdictAt;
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
