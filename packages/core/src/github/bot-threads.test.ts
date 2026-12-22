import { describe, expect, test } from "vitest";
import { PackSettings, type PrState, type ResolvedPack } from "@clanker/api";
import { bot, checkRun, comment, HEAD_SHA, OLD_SHA, prNode, review, thread, user } from "../testing/github/pr-fixtures";
import { planRequest } from "./bot-threads";
import type { PrNode, RawContext, RawThread } from "./pr-query";
import { buildPrState, failedBotCheck } from "./pr-state";
import { prWaits } from "./pr-waits";

// Un bot que administra sus threads: contesta cada respuesta, decide si el hallazgo sigue abierto y a veces no publica
// otra review. La línea de tiempo de "arreglo parcial" copia la de un PR real, con textos inventados.

const ME = user("simon");
const BOT = bot("review-bot");
const pack: ResolvedPack = {
  id: "example",
  ...PackSettings.parse({
    reviewBot: {
      logins: ["review-bot", "review-bot[bot]"],
      request: { type: "comment", body: "/review" },
      lgtm: { reviewState: ["APPROVED", "COMMENTED"], bodyMatch: "LGTM", sameSha: true },
      resolvableAuthors: ["review-bot"],
      docs: {
        request: { type: "comment", body: "/review docs" },
        reviewMatch: "^Docs:",
        lgtm: { reviewState: ["APPROVED", "COMMENTED"], bodyMatch: "^(Docs: ok|LGTM)", sameSha: true },
        paths: [{ repos: ["acme/api"], globs: ["docs/**"] }],
      },
      verdict: { match: "<!-- review-id=(\\d+) -->", incomplete: "^No terminé", check: { name: "/review", id: "^review:(\\d+)$" } },
      threads: { decisions: { fixed: "^Arreglado", declined: "^Descarte aceptado", open: "^Sigue abierto" } },
    },
    conventions: { commentPrefix: "[clanker] " },
  }),
};
const oldPack: ResolvedPack = { ...pack, reviewBot: { ...pack.reviewBot!, verdict: undefined, threads: undefined } };

const t = (hhmm: string) => `2026-12-22T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}Z`;
const ms = (hhmm: string) => Date.parse(t(hhmm));
const verdict = (id: number, at: string, { body = "", sha = HEAD_SHA } = {}) => review(BOT, "COMMENTED", { body: `${body}\n\n<!-- review-id=${id} -->`, sha, at: t(at) });
const inline = (at: string) => review(BOT, "COMMENTED", { body: "", at: t(at) });
const check = (id: number, outcome: Parameters<typeof checkRun>[1] = "SUCCESS", at = "15:13"): RawContext => ({ ...checkRun("/review", outcome), startedAt: t(at), externalId: `review:${id}` }) as RawContext;
const head = (...contexts: RawContext[]) => ({ oid: HEAD_SHA, committedDate: t("15:00"), contexts });
type Reply = [who: typeof ME, body: string, at: string];
const finding = (replies: Reply[] = [], opts: { resolved?: boolean; from?: string; at?: string } = {}): RawThread => {
  const raw = thread(BOT, "Falta el nombre del error", { resolved: opts.resolved, at: t(opts.at ?? "14:45"), replies: replies.map(([by, body, at]) => [by, body, t(at)]) });
  raw.comments.nodes[0]!.path = "lib/logger.rb";
  if (opts.from) raw.comments.nodes[0]!.pullRequestReview = { fullDatabaseId: opts.from };
  return raw;
};
const idOf = (raw: RawThread) => raw.comments.nodes[0]!.fullDatabaseId;
const build = (overrides: Partial<PrNode>, using = pack): PrState => buildPrState(prNode(overrides), { pack: using, viewer: "simon" });

const pr = { account: "simon", repo: "acme/api", number: 1 };
const round = (state: PrState, args: { after: string; docs?: boolean; followUp?: boolean; capped?: boolean }, now = "15:16") =>
  prWaits({ get: () => Promise.resolve(state) }, { now: () => ms(now) }).botRound.probe!({ pr, ...args, after: ms(args.after) });
const follow = (state: PrState, repliedAt: string | null, now = "15:16") =>
  prWaits({ get: () => Promise.resolve(state) }, { now: () => ms(now) }).botFollowUp.probe!({ pr, repliedAt: repliedAt && ms(repliedAt) } as never);

const FIXED: Reply = [ME, "[clanker] fixed en 8105c6c", "14:51"];
const OPEN: Reply = [BOT, "Sigue abierto. El primer spec quedó bien, falta el segundo.", "15:14:26"];

describe("la ronda del bot", () => {
  const partial = finding([FIXED, [ME, "[clanker] dejé ambos casos", "15:03"], OPEN]);

  test("la respuesta inline con body vacío no es el resultado: se espera el veredicto, que llega después", async () => {
    const before = { reviews: [verdict(1, "14:45", { sha: OLD_SHA }), inline("15:14:26")], reviewThreads: [partial] };
    const running = build({ ...before, head: head(check(2, "IN_PROGRESS")) });
    expect(running.bot).toMatchObject({ state: "findings", sha: OLD_SHA, followUp: { running: true, awaiting: [] } });
    expect(await round(running, { after: "15:13:42" })).toBeUndefined();

    const done = build({ ...before, reviews: [...before.reviews, verdict(2, "15:15:30", { body: "Nada nuevo, los anteriores siguen vigentes" })], head: head(check(2)) });
    const result = await round(done, { after: "15:13:42" });
    expect(result).toMatchObject({ outcome: "findings", output: { items: [{ id: idOf(partial), path: "lib/logger.rb" }] } });
    const { text } = (result!.output as { items: { text: string }[] }).items[0]!;
    // El hallazgo original, nuestras respuestas y la última del bot, que es lo pendiente.
    expect(text).toMatch(/^Falta el nombre del error[\s\S]*fixed en 8105c6c[\s\S]*dejé ambos casos[\s\S]*falta el segundo[\s\S]*lo pendiente es solo lo que dice su último mensaje/);
  });

  test("sin veredicto nuevo, en el seguimiento basta con que el bot insista", async () => {
    const state = build({ reviews: [verdict(1, "14:45"), inline("15:14:26")], reviewThreads: [partial], head: head(check(1)) });
    expect(await round(state, { after: "15:02" })).toMatchObject({ outcome: "follow" });
    expect(await follow(state, "15:02")).toEqual({ outcome: "ready", output: { requestedAt: ms("15:02"), followUp: true } });
    expect(await round(state, { after: "15:02", followUp: true })).toMatchObject({ outcome: "findings", output: { items: [{ id: idOf(partial) }] } });
  });

  test.each([
    ["arreglo", "Arreglado: ya registra el error"],
    ["descarte", "Descarte aceptado: el invariante lo cubre"],
  ])("un %s aceptado no vuelve a triage aunque el thread siga sin sincronizar, y el LGTM llega sin push", async (_name, said) => {
    const closed = finding([FIXED, [BOT, said, "15:10"]]);
    const reviews = [verdict(1, "14:45"), inline("15:10")];
    const waiting = build({ reviews, reviewThreads: [closed], head: head(check(1)) });
    expect(waiting.bot).toMatchObject({ findings: [], followUp: { awaiting: [] } });
    expect(await follow(waiting, "14:50", "15:12")).toBeUndefined();

    const approved = build({ reviews: [...reviews, verdict(1, "15:12", { body: "LGTM" })], reviewThreads: [closed], head: head(check(1)) });
    expect(await follow(approved, "14:50")).toMatchObject({ outcome: "ready" });
    expect(await round(approved, { after: "14:50", followUp: true })).toMatchObject({ outcome: "lgtm", output: { sha: HEAD_SHA } });
  });

  test("un thread que espera al bot no vuelve a triage, pero uno nuevo de la misma ronda sí", async () => {
    const waiting = finding([[ME, "[clanker] no aplica", "15:05"]]);
    const proof = finding([FIXED, [BOT, "Arreglado", "15:00"]], { resolved: true });
    const reviews = [verdict(2, "15:15")];
    const only = build({ reviews, reviewThreads: [waiting, proof], head: head(check(2)) });
    expect(only.bot).toMatchObject({ state: "findings", findings: [], followUp: { awaiting: [idOf(waiting)], legacy: [] } });
    expect(await round(only, { after: "15:13" })).toEqual({ outcome: "follow", output: { requestedAt: ms("15:13") } });

    const fresh = finding([], { at: "15:15" });
    const both = build({ reviews, reviewThreads: [waiting, proof, fresh], head: head(check(2)) });
    expect(await round(both, { after: "15:13" })).toMatchObject({ outcome: "findings", output: { items: [{ id: idOf(fresh), text: "Falta el nombre del error" }] } });
  });

  test("un aviso del bot no es una decisión, y un thread que reabre sigue con su último estado", () => {
    const notice = finding([[ME, "[clanker] no aplica", "15:05"], [BOT, "Subí la severidad de este finding", "15:06"]]);
    const reopened = { ...finding([FIXED, OPEN]), resolvedBy: null };
    const { bot: said } = build({ reviews: [verdict(1, "14:45")], reviewThreads: [notice, reopened], head: head(check(1)) });
    expect(said.followUp!.awaiting).toEqual([idOf(notice)]);
    expect(said.findings).toMatchObject([{ id: idOf(reopened), insisted: 1 }]);
  });

  test("pide otra ronda si el bot no contesta en waitSec, y no antes", async () => {
    const state = build({ reviews: [verdict(1, "14:45")], reviewThreads: [finding([[ME, "[clanker] no aplica", "15:05"]])], head: head(check(1)) });
    expect(await follow(state, "15:04", "15:14")).toBeUndefined();
    expect(await follow(state, "15:04", "15:16")).toEqual({ outcome: "again" });
  });

  test("tras insistir demasiado, o sin más rondas que pedir, decide una persona con el motivo", async () => {
    const again: Reply[] = [FIXED, OPEN, [ME, "[clanker] así", "15:20"], [BOT, "Sigue abierto", "15:22"], [ME, "[clanker] y así", "15:25"], [BOT, "Sigue abierto. Falta el segundo caso", "15:27"]];
    const state = build({ reviews: [verdict(1, "14:45")], reviewThreads: [finding(again)], head: head(check(1)) });
    expect(await round(state, { after: "15:24", followUp: true }, "15:28")).toMatchObject({ outcome: "stuck", output: { reason: expect.stringMatching(/3 veces lib\/logger\.rb[\s\S]*Falta el segundo caso/), items: [{}] } });
    const quiet = build({ reviews: [verdict(1, "14:45")], reviewThreads: [finding([[ME, "[clanker] no aplica", "15:05"]])], head: head(check(1)) });
    expect(await round(quiet, { after: "15:10", capped: true })).toMatchObject({ outcome: "stuck", output: { reason: expect.stringContaining("máximo de rondas") } });
  });

  test("una ronda a medias o un check que falla se reintentan, y los hallazgos que alcanzó a dejar se atienden", async () => {
    const partial = build({ reviews: [verdict(2, "15:15", { body: "No terminé la review" })], reviewThreads: [finding()], head: head(check(2, "NEUTRAL")) });
    expect(await round(partial, { after: "15:12" })).toMatchObject({ outcome: "findings", output: { items: [{ path: "lib/logger.rb" }] } });
    const half = build({ reviews: [verdict(2, "15:15", { body: "No terminé la review" })], head: head(check(2, "NEUTRAL")) });
    expect(await round(half, { after: "15:12" })).toEqual({ outcome: "failed" });
    const failed = build({ reviews: [verdict(1, "14:45")], reviewThreads: [finding()], head: head(check(2, "FAILURE")) });
    expect(await round(failed, { after: "15:12" })).toEqual({ outcome: "failed" });
  });
});

describe("de qué commit y de qué review es el LGTM", () => {
  test("uno de un head anterior no vale", async () => {
    const state = build({ reviews: [verdict(1, "15:15", { body: "LGTM", sha: OLD_SHA })], head: head() });
    expect(state.bot.state).toBe("none");
    expect(await round(state, { after: "15:12" })).toBeUndefined();
  });

  test("uno sin check del bot es de docs aunque diga lo mismo", async () => {
    const state = build({ reviews: [verdict(9, "15:15", { body: "LGTM" })], head: head(check(1)) });
    expect(state.bot).toMatchObject({ state: "none", docs: { state: "lgtm" } });
    expect(await round(state, { after: "15:12" })).toBeUndefined();
    expect(await round(state, { after: "15:00", docs: true })).toMatchObject({ outcome: "lgtm" });
  });

  test("los threads de docs van solo en docs", () => {
    const docs = verdict(9, "15:15", { body: "Docs: 1 must-fix" });
    docs.body = "Docs: 1 must-fix <!-- review-id=9 -->";
    const [code, ofDocs] = [finding(), finding([], { from: docs.fullDatabaseId })];
    const { bot: said } = build({ reviews: [verdict(1, "15:10"), docs], reviewThreads: [code, ofDocs], head: head(check(1)) });
    expect(said.findings.map((f) => f.id)).toEqual([idOf(code)]);
    expect(said.docs!.findings.map((f) => f.id)).toEqual([idOf(ofDocs)]);
  });
});

describe("un bot que no administra sus threads", () => {
  const ignored = finding([[ME, "[clanker] no aplica", "15:05"]]);

  test("lo demuestra un resultado posterior que no contesta la respuesta: se pide otra ronda", async () => {
    const node = { reviews: [verdict(2, "15:15")], reviewThreads: [ignored], head: head(check(2)) };
    const state = build(node);
    expect(state.bot.followUp!.legacy).toEqual([idOf(ignored)]);
    expect(await round(state, { after: "15:13" })).toEqual({ outcome: "again" });
  });

  test("una reacción, un thread que resolvió él o una decisión en el PR bastan para lo contrario", () => {
    const seen = structuredClone(ignored);
    seen.comments.nodes[1]!.reactionGroups = [{ content: "EYES", createdAt: t("15:06") }];
    const resolved = { ...finding([], { resolved: true }), resolvedBy: { login: "review-bot[bot]" } };
    for (const reviewThreads of [[seen], [ignored, resolved], [ignored, finding([FIXED, OPEN])]]) {
      expect(build({ reviews: [verdict(2, "15:15")], reviewThreads, head: head(check(2)) }).bot.followUp!.legacy).toEqual([]);
    }
  });

  test("sin las opciones en el pack todo sigue como antes: sin seguimiento y con cada thread abierto como hallazgo", async () => {
    const state = build({ reviews: [verdict(2, "15:15")], reviewThreads: [ignored], head: head(check(2)) }, oldPack);
    expect(state.bot).not.toHaveProperty("followUp");
    expect(state.bot.findings).toEqual([{ id: idOf(ignored), path: "lib/logger.rb", text: "Falta el nombre del error" }]);
    expect(await round(state, { after: "15:13" })).toMatchObject({ outcome: "findings" });
    expect(await follow(state, "15:05")).toEqual({ outcome: "none" });
    expect(await round(build({ reviews: [], head: head() }, oldPack), { after: "14:00" }, "15:59")).toBeUndefined();
  });
});

describe("planRequest", () => {
  const plan = (overrides: Partial<PrNode>, now = "15:30", using = pack) => {
    const node = prNode(overrides);
    return planRequest(node, using.reviewBot!, { failedAt: failedBotCheck(node, using).failedCheckStartedAt, now: ms(now) });
  };
  const asked = (...at: string[]) => at.map((when) => comment(ME, "/review", t(when)));
  const waiting = finding([[ME, "[clanker] no aplica", "15:20"]]);
  const proof = finding([FIXED, [BOT, "Arreglado", "15:00"]], { resolved: true });

  test("pide si el head no tiene resultado, aunque queden threads abiertos", () => {
    expect(plan({ reviews: [verdict(1, "14:45", { sha: OLD_SHA })], reviewThreads: [waiting, finding()], comments: asked("14:42"), head: head() })).toEqual({ type: "post" });
  });

  test("con solo respuestas espera su decisión, y pasado waitSec pide", () => {
    const node = { reviews: [verdict(1, "15:15")], reviewThreads: [waiting, proof], comments: asked("15:13"), head: head(check(1)) };
    expect(plan(node, "15:25")).toEqual({ type: "wait", requestedAt: ms("15:20") - 1, followUp: true });
    expect(plan(node, "15:31")).toEqual({ type: "post" });
  });

  test("no repite con una ronda en curso, recién pedida o sin nada nuevo", () => {
    expect(plan({ comments: asked("15:13"), head: head(check(1, "IN_PROGRESS")) })).toEqual({ type: "wait", requestedAt: ms("15:13") - 1 });
    expect(plan({ comments: asked("15:27"), head: head() })).toEqual({ type: "wait", requestedAt: ms("15:27") });
    expect(plan({ reviews: [verdict(1, "15:15", { body: "LGTM" })], comments: asked("15:13"), head: head(check(1)) })).toEqual({ type: "wait", requestedAt: ms("15:15") - 1 });
  });

  test("reintenta una ronda que falló o quedó a medias aunque se haya pedido recién", () => {
    expect(plan({ comments: asked("15:27"), head: head(check(1, "FAILURE", "15:28")) })).toEqual({ type: "post" });
    expect(plan({ reviews: [verdict(1, "15:29", { body: "No terminé" })], comments: asked("15:27"), head: head(check(1, "NEUTRAL")) })).toEqual({ type: "post" });
  });

  test("a la tercera sobre el mismo head no pide más; los pedidos de otro head no cuentan", () => {
    const node = { reviews: [verdict(1, "15:12")], reviewThreads: [waiting, proof], head: head(check(1)) };
    expect(plan({ ...node, comments: asked("14:00", "15:02", "15:10") }, "15:40")).toEqual({ type: "post" });
    expect(plan({ ...node, comments: asked("15:02", "15:06", "15:10") }, "15:40")).toEqual({ type: "wait", requestedAt: ms("15:10"), capped: true });
  });

  test("sin threads en el pack siempre pide", () => {
    expect(plan({ comments: asked("15:29"), head: head(check(1, "IN_PROGRESS")) }, "15:30", oldPack)).toEqual({ type: "post" });
  });
});
