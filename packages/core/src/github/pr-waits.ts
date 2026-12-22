import { PrRef, PrState, type BotFinding } from "@clanker/api";
import * as z from "zod";
import type { ExternalEvent, WaitDef, WaitResult } from "../flows/catalog";
import type { Prs } from "./prs";

/**
 * Lo que `flows.signal` entrega a estos waits (Watch, fase 2): un hecho del PR con su estado ya
 * normalizado. El wait decide con el mismo `PrState` que lee `probe`, así que signal y sondeo no pueden
 * discrepar.
 */
const PrEvent = z.object({ pr: PrRef, state: PrState });

const sameRepoPr = (a: PrRef, b: PrRef) => a.repo === b.repo && a.number === b.number;

/**
 * Cuánto espera `pr.ci` a que aparezca el primer check de un head antes de dar por hecho que el repo no
 * tiene CI. GitHub registra los checks de un push en segundos, pero un CI externo puede tardar un par de
 * minutos en enterarse.
 */
export const NO_CI_GRACE_MS = 5 * 60_000;

/** Cuándo vio Watch (o `pr.publish`) por primera vez el head de un PR. `sha` es ese head; `at`, ms. */
export interface HeadSeen {
  sha: string;
  at: number;
}

export interface PrWaitsOptions {
  /**
   * El head que el caché de PRs tiene de `pr` y desde cuándo; `undefined` si no lo conoce. Sin esto un PR
   * sin checks nunca cuenta como "sin CI": `pr.ci` espera hasta su plazo.
   */
  headSeen?(pr: PrRef): HeadSeen | undefined;
  now?: () => number;
}

/** Los tipos de evento que cierran estos waits: el `name` de cada uno. */
const PR_EVENT_TYPES = ["pr.botReview", "pr.botReviewOrFailure", "pr.botRound", "pr.botFollowUp", "pr.ci", "pr.merged"] as const;

/**
 * El hecho que Watch entrega a `flows.signal` cada vez que cambia el `PrState` de un PR: uno por tipo de
 * wait, todos con el mismo estado. Cada wait decide con su propia regla si eso es lo que esperaba.
 */
export function signalPr(signal: (event: ExternalEvent) => void, pr: PrRef, state: PrState): void {
  for (const type of PR_EVENT_TYPES) signal({ type, pr, state });
}

/** Cuál PR espera un wait según su clave (`WaitDef.key`), o `undefined` si no es de un PR. */
export function prOfWaitKey(key: string): { repo: string; number: number } | undefined {
  const match = /^pr:([^/\s#]+\/[^/\s#]+)#(\d+):/.exec(key);
  return match ? { repo: match[1]!, number: Number(match[2]) } : undefined;
}

/**
 * Un wait sobre el estado de un PR. `decide` mira el `PrState` y devuelve el resultado o `undefined` si lo
 * esperado todavía no pasó; `match` lo aplica al estado del evento y `probe` al que lee `prs.get`.
 */
function prWait<A extends z.ZodObject<{ pr: typeof PrRef }>>(wait: {
  name: (typeof PR_EVENT_TYPES)[number];
  args: A;
  outcomes: string[];
  key: string;
  decide(state: PrState, args: z.infer<A>): WaitResult | undefined;
  prs: Pick<Prs, "get">;
}): WaitDef<A> {
  const { name, args, outcomes, decide, prs } = wait;
  return {
    name,
    args,
    outcomes,
    key: ({ pr }) => `pr:${pr.repo}#${pr.number}:${wait.key}`,
    match(event: ExternalEvent, value) {
      if (event.type !== name) return undefined;
      const { pr, state } = PrEvent.parse(event);
      return sameRepoPr(pr, value.pr) ? decide(state, value) : undefined;
    },
    async probe(value) {
      return decide(await prs.get(value.pr), value);
    },
  };
}

/** Un ítem para el brief de triage (`TriageBrief`): lo que el bot o el CI piden arreglar. */
interface TriageItem {
  id: string;
  kind: "bot" | "ci";
  path?: string;
  line?: number;
  text: string;
  /** Solo un check de CI que el pack declara flaky conocido. */
  flaky?: true;
  /** Solo un check de CI: lo que dice de su falla y dónde verla (`ci.failureReport` lo usa para traer el detalle). */
  description?: string;
  url?: string;
}

const ms = (iso: string | undefined) => (iso === undefined ? -Infinity : Date.parse(iso));

/** El hallazgo como lo lee el triage: con respuestas, la conversación entera y qué es lo que sigue pendiente. */
function triageItem({ id, path, line, text, conversation, insisted }: BotFinding): TriageItem {
  const thread = conversation?.map((c) => `${c.author}: ${c.text}`).join("\n\n");
  const full = [
    text,
    thread && `Respuestas del thread, en orden:\n\n${thread}`,
    insisted && "El bot leyó la última respuesta y lo mantiene abierto: lo pendiente es solo lo que dice su último mensaje.",
  ];
  return { id, kind: "bot", ...(path && { path }), ...(line && { line }), text: full.filter(Boolean).join("\n\n") };
}

interface BotWaitArgs {
  after: number;
  docs?: boolean | null;
  /** Se espera la decisión del bot sobre respuestas, sin haber pedido otra ronda: puede no traer un resultado nuevo. */
  followUp?: boolean | null;
  capped?: boolean | null;
}

/** Lo que dice hoy el bot sobre lo que se le pidió o respondió en `after`; `undefined` si hay que seguir esperando. */
function decideBot({ bot }: PrState, { after, docs, followUp, capped }: BotWaitArgs, now: number): WaitResult | undefined {
  // El check que falla es el del comando de código: no dice nada del docs review.
  const review = docs ? (bot.docs ?? { state: "none" as const, findings: [] }) : bot;
  const arrived = review.state !== "none" && ms(review.at) > after;
  const about = { sha: review.sha, reviewId: review.reviewId };
  const findings = () => ({ outcome: "findings", output: { ...about, items: review.findings.map(triageItem) } });
  if (arrived && review.state === "lgtm") return { outcome: "lgtm", output: about };
  if (docs) return arrived ? findings() : undefined;

  const follow = bot.followUp;
  if (follow?.running) return undefined;
  const failedAt = ms(bot.failedCheckStartedAt);
  if (arrived ? (bot.incomplete && bot.findings.length === 0) || (follow && failedAt > ms(bot.at)) : failedAt > after) return { outcome: "failed" };
  if (!follow) return arrived ? findings() : undefined;

  const decided = followUp && follow.awaiting.length === 0 && ms(follow.lastDecisionAt) > after;
  if ((arrived || decided) && bot.findings.length > 0) {
    if (follow.stuck.length === 0) return findings();
    const reason = bot.findings
      .filter((f) => follow.stuck.includes(f.id))
      .map((f) => `El bot mantuvo abierto ${f.insisted} veces ${f.path ? `${f.path}${f.line ? `:${f.line}` : ""}` : `el thread ${f.id}`}. Lo último que dijo: ${f.conversation?.at(-1)?.text ?? f.text}`)
      .join("\n\n");
    return { outcome: "stuck", output: { ...findings().output, reason } };
  }
  if (arrived && follow.legacy.length > 0) return { outcome: "again" };
  if (capped) return { outcome: "stuck", output: { items: [], reason: "Ya se le pidió al bot el máximo de rondas sobre este commit y sigue sin aprobarlo." } };
  return now - Math.max(after, ms(follow.lastReplyAt), ms(follow.lastDecisionAt)) >= follow.waitSec * 1000 ? { outcome: "again" } : undefined;
}

/** Desde cuándo `pr.botRound` deja la espera a `pr.botFollowUp`: bajo el plazo del nodo de la plantilla (540 s). */
const ROUND_WAIT_MS = 8 * 60_000;

/**
 * Los waits sobre un PR (`docs/design.html#d-flows`): `pr.botReview`, `pr.ci` y `pr.merged`. Sin
 * efectos: solo leen. Un sondeo que falla (cuota, red) deja el wait esperando y se reintenta en el
 * siguiente.
 *
 * - `pr.botReview { pr, after, docs? }`: con `docs` mira el docs review del pack (`bot.docs`) en vez del de código,
 *   sin `failed`. `after` es `requestedAt` (ms) de `review.requestBot` o `review.requestDocs`; solo cuenta una
 *   review del bot posterior. `lgtm` (solo si la regla del pack lo da: ver `PrState.bot`) o `findings`
 *   con `items` para triage. Sin bot en el pack nunca resuelve: el flujo no lo espera porque
 *   `review.requestBot` da `none`. `pr.botReviewOrFailure` también da `failed` si no llegó la
 *   review y falló una ejecución iniciada después del pedido, nunca la del intento anterior.
 * - `pr.botRound { pr, after, docs?, followUp?, capped? }`: como `pr.botReviewOrFailure`, y entiende a un bot que
 *   administra sus threads (`PrState.bot.followUp`). `findings` trae solo lo que hay que atender, también cuando el bot
 *   insiste sin publicar otro resultado (`followUp`). `stuck` (con `reason` e `items`): insistió demasiado en un thread, o
 *   ya no se le pueden pedir más rondas (`capped`). `again`: hay que pedir otra ronda. `follow`: falta su decisión sobre
 *   las respuestas, o la ronda se alarga; se sigue en `pr.botFollowUp`, que recibe `requestedAt`.
 * - `pr.botFollowUp { pr, after?, repliedAt? }`: `ready` (con `requestedAt` y `followUp`) apenas `pr.botRound` tiene qué
 *   decir, `again` si venció la espera, y `none` si no hay nada que esperar: el pack no declara `reviewBot.threads`, o no
 *   se respondió ningún thread que el bot administre.
 * - `pr.ci { pr }`: `ok` con el CI verde, `fail` con `failures` apenas un check que cuenta falla (sin
 *   esperar a los pendientes). Con los checks pendientes sigue esperando. Cada falla trae `flaky: true` si
 *   el pack la declara flaky conocida. Un head sin ningún check que cuente (`ci.state === "none"`) también
 *   es `ok` (un repo sin CI no espera para siempre), pero solo cuando el caché lo conoce (`headSeen`, con ese mismo
 *   sha) desde hace `NO_CI_GRACE_MS`: antes puede ser un CI que aún no registra sus checks. Un PR que
 *   el caché no conoce, o con un head distinto del leído, sigue esperando. Watch solo avisa por `signal` los
 *   cambios del PR, y el tiempo sin checks no lo es: este caso lo cierra el sondeo del wait.
 * - `pr.merged { pr }`: `merged` (con `sha` del merge) o `closed` si lo cerraron sin mergear.
 */
export function prWaits(prs: Pick<Prs, "get">, { headSeen, now = Date.now }: PrWaitsOptions = {}) {
  const prArgs = z.object({ pr: PrRef });
  // Las corridas ya iniciadas y los flujos propios esperan solo lgtm/findings.
  const botWait = (name: "pr.botReview" | "pr.botReviewOrFailure") =>
    prWait({
      name,
      // `docs`: lo que se espera es el docs review (`bot.docs`), no el de código; es lo que da `review.requestDocs`.
      args: z.object({ pr: PrRef, after: z.number(), docs: z.boolean().nullish() }),
      outcomes: name === "pr.botReview" ? ["lgtm", "findings"] : ["lgtm", "findings", "failed"],
      key: "botReview",
      prs,
      decide(state, args) {
        const result = decideBot(state, args, now());
        if (result?.outcome === "stuck") return { ...result, outcome: "findings" };
        return result && (result.outcome === "again" || (result.outcome === "failed" && name === "pr.botReview")) ? undefined : result;
      },
    });
  return {
    botReview: botWait("pr.botReview"),
    botReviewOrFailure: botWait("pr.botReviewOrFailure"),
    botRound: prWait({
      name: "pr.botRound",
      args: z.object({ pr: PrRef, after: z.number(), docs: z.boolean().nullish(), followUp: z.boolean().nullish(), capped: z.boolean().nullish() }),
      outcomes: ["lgtm", "findings", "failed", "again", "follow", "stuck"],
      key: "botReview",
      prs,
      decide(state, args) {
        const result = decideBot(state, args, now());
        const { followUp, state: said, at } = state.bot;
        if (result || args.docs || !followUp) return result;
        const arrived = said !== "none" && ms(at) > args.after && !followUp.running;
        return arrived || args.followUp || now() - args.after >= ROUND_WAIT_MS ? { outcome: "follow", output: { requestedAt: args.after } } : undefined;
      },
    }),
    botFollowUp: prWait({
      name: "pr.botFollowUp",
      args: z.object({ pr: PrRef, after: z.number().nullish(), repliedAt: z.number().nullish() }),
      outcomes: ["ready", "again", "none"],
      key: "botReview",
      prs,
      decide(state, { after, repliedAt }) {
        const since = after ?? repliedAt;
        if (!state.bot.followUp || since == null) return { outcome: "none" };
        const result = decideBot(state, { after: since, followUp: true }, now());
        return result && (result.outcome === "again" ? result : { outcome: "ready", output: { requestedAt: since, followUp: true } });
      },
    }),
    ci: prWait({
      name: "pr.ci",
      args: prArgs,
      outcomes: ["ok", "fail"],
      key: "ci",
      prs,
      decide({ ci }, { pr }) {
        if (ci.state === "green") return { outcome: "ok", output: { sha: ci.sha } };
        if (ci.state === "none") {
          const seen = headSeen?.(pr);
          return seen?.sha === ci.sha && now() - seen.at >= NO_CI_GRACE_MS ? { outcome: "ok", output: { sha: ci.sha } } : undefined;
        }
        if (ci.state !== "red") return undefined;
        const failures = ci.failing.map((name): TriageItem => {
          const detail = ci.details?.[name] ?? {};
          return {
            id: `ci:${name}`,
            kind: "ci",
            text: [`El check ${name} falló en ${ci.sha.slice(0, 7)}.`, detail.description, detail.url && `Detalle: ${detail.url}`].filter(Boolean).join("\n"),
            ...(ci.flaky.includes(name) && { flaky: true as const }),
            ...detail,
          };
        });
        return { outcome: "fail", output: { sha: ci.sha, failures } };
      },
    }),
    merged: prWait({
      name: "pr.merged",
      args: prArgs,
      outcomes: ["merged", "closed"],
      key: "merged",
      prs,
      decide({ state, mergeCommitSha }) {
        if (state === "merged") return { outcome: "merged", output: { sha: mergeCommitSha } };
        return state === "closed" ? { outcome: "closed" } : undefined;
      },
    }),
  };
}
