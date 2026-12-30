// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// API smoke test: boots the real harness server (node server/index.ts)
// against a throwaway home directory and exercises the HTTP surface the
// app depends on. The config pins a local fake engine and inert shadow
// entries so the suite is deterministic with or without agent CLIs installed
// and exercises the shadow-instance behavior end to end.
// This file fires many revokes within a minute (bots, rooms and settings changes). The revoke marker's per-minute write budget and the drain pace
// (server/memory/revoke-budget.ts) have their own tests; here both are lifted in the server child, exactly as index-2.test.ts does, so a turn is not
// held behind marker work they are pacing. Set before the harness module starts the child.
vi.hoisted(() => { process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET = "1"; });
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// These cases need connected apps, which run through Flux Router only: the
// harness points its build at a fake broker when this is set.
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { intakeChips, intakeNarrowPickChips, type IntakeCandidate, type IntakeCardData } from "../shared/intake-turn.ts";
import { SERVER_DIR, indexDisplayApis, startInternalFixtureTurn, stopFixtureTurn } from "./testing/index-harness.ts";
// MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 a62419d6d5 3ad2b8f428: native execution evidence belongs to durable rows actually displayed; normal actions use their opaque public handles.
const { api, desktopApi } = indexDisplayApis();

// ── the new-bot setup conversation ────────────────────────────────────
//
// POST /api/bots/:botId/intake. Everything here asserts a CONTRACT — a step,
// a chip built by the shared helper, an outcome, a bot that was not renamed —
// and deliberately not a sentence. The copy on these cards is meant to be
// edited; pinning it here would make every edit look like a regression, and
// several stale tests in this repo were written exactly that way.
// The suite timeout is deliberate and generous: this describe runs last in a
// ten-minute file, and every answer classifies the WHOLE catalogue (~465ms
// measured, see the memo comment beside `intakeCandidates`). The default 20s
// is a load measurement here rather than a contract.
describe("new-bot setup conversation", () => {
  interface IntakeCard {
    title: string;
    subtitle: string;
    options: string[];
    answered?: string;
    dismissed?: boolean;
    intake?: IntakeCardData;
  }
  interface TranscriptMessage {
    id: string;
    role: "bot" | "user";
    kind: string;
    text?: string;
    card?: IntakeCard;
  }

  const makeBot = async (name: string, description = ""): Promise<{ id: string; name: string; threadId: string }> =>
    (await desktopApi("POST", "/api/bots", { name, title: "Test", description, color: "purple" })).body.bot;

  const transcript = async (threadId: string): Promise<TranscriptMessage[]> =>
    (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;

  /** The question on the table, read the way the renderer reads it: the LAST
   * intake card the server has not recorded an answer on. */
  const openQuestion = (messages: readonly TranscriptMessage[]): TranscriptMessage | null => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.kind !== "options" || !message.card?.intake) continue;
      if (message.card.answered !== undefined || message.card.dismissed) continue;
      return message;
    }
    return null;
  };

  const openCardOf = async (threadId: string): Promise<IntakeCard> => {
    const open = openQuestion(await transcript(threadId));
    expect(open?.card?.intake).toBeTruthy();
    return open!.card!;
  };

  const openIdOf = async (threadId: string): Promise<string> => {
    const open = openQuestion(await transcript(threadId));
    expect(open).toBeTruthy();
    return open!.id;
  };

  /** One turn: whatever the person said or pressed, sent back verbatim. */
  const say = async (bot: { id: string; threadId: string }, text: string) => {
    const messageId = await openIdOf(bot.threadId);
    const response = await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, text });
    return { messageId, response };
  };

  const close = async (
    bot: { id: string; threadId: string },
    messageId: string,
    outcome: "profile" | "general" | "library",
  ) => desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, outcome });

  const intakeCards = (messages: readonly TranscriptMessage[]): IntakeCard[] =>
    messages.flatMap((message) => (message.card?.intake ? [message.card] : []));

  /** Measured against the shipped catalogue, and re-derived rather than
   * assumed: the catalogue grew (201 single-bot profiles now), and "chasing
   * invoices" reaches two of them firmly (collections, coin), so it forks. The
   * firm answer must reach exactly ONE profile on a whole word; "meal
   * planning" reaches only meal-planner. Re-derive when the catalogue grows. */
  const FIRM_ANSWER = "meal planning";
  /** The same topic word alone. One word cannot corroborate itself, so it is
   * thin by construction however well it matches. */
  const THIN_ANSWER = "meal";
  /** Three topic words that reach more than one profile firmly. */
  const FORKED_ANSWER = "reading my trading charts";
  /** No topic words at all. */
  const EMPTY_ANSWER = "hi";

  it("seeds one open question and nothing else to answer", async () => {
    const bot = await makeBot("Freshly Made");
    const card = await openCardOf(bot.threadId);
    expect(card.intake).toMatchObject({ step: "open", asked: 1 });
    // No chips on the opening question: the composer is the answer.
    expect(card.options).toEqual([]);
    expect(intakeCards(await transcript(bot.threadId))).toHaveLength(1);
  });

  it("greets a bot hired with a job without asking for it again", async () => {
    const bot = await makeBot("Planner", "Plan meals for the week");
    const messages = await transcript(bot.threadId);
    expect(messages).toContainEqual(expect.objectContaining({ role: "bot", kind: "text" }));
    expect(intakeCards(messages)).toEqual([]);
  });

  it("proposes a speciality on ONE question when the answer is firm", async () => {
    const bot = await makeBot("Firm Answer");
    expect((await say(bot, FIRM_ANSWER)).response.status).toBe(202);

    const messages = await transcript(bot.threadId);
    // the person's own words are in the transcript, and the question is spent
    expect(messages.some((message) => message.role === "user" && message.text === FIRM_ANSWER)).toBe(true);
    expect(intakeCards(messages)[0]!.answered).toBe(FIRM_ANSWER);

    const card = openQuestion(messages)!.card!;
    expect(card.intake!.step).toBe("confirm");
    expect(card.intake!.outcome).toBe("profile");
    expect(card.intake!.asked).toBe(1);
    expect(card.intake!.candidate!.slug).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    expect(card.intake!.candidate!.name).toBeTruthy();
    // A firm answer is never asked a second question.
    expect(intakeCards(messages).filter((entry) => entry.intake!.step === "narrow")).toHaveLength(0);
  });

  it("asks a SECOND question rather than guessing a profile from a thin answer", async () => {
    const bot = await makeBot("Thin Answer");
    expect((await say(bot, THIN_ANSWER)).response.status).toBe(202);

    const card = await openCardOf(bot.threadId);
    // The contract: a thin answer buys a question. Not a profile, and not a
    // silent install of the profile the word happened to brush against.
    expect(card.intake!.step).toBe("narrow");
    expect(card.intake!.asked).toBe(2);
    expect(card.intake!.candidate!.name).toBeTruthy();
    expect(card.intake!.outcome).toBeUndefined();

    // …and the SAME topic word inside a fuller sentence does resolve, which
    // is what makes this a strength tier rather than a blanket refusal.
    const firm = await makeBot("Firm Companion");
    await say(firm, FIRM_ANSWER);
    expect((await openCardOf(firm.threadId)).intake!.step).toBe("confirm");
  });

  it("resolves the one clarifier from the combined intent, with an explicit correction taking priority", async () => {
    const continued = await makeBot("Carry The Opening Intent");
    await say(continued, THIN_ANSWER);
    expect((await openCardOf(continued.threadId)).intake!.step).toBe("narrow");
    await say(continued, "planning them");
    // "planning them" alone has no meal subject. The opening answer is the
    // missing context, so this must take the same firm profile branch as
    // "meal planning" without asking a duplicated third question.
    expect((await openCardOf(continued.threadId)).intake).toMatchObject({
      step: "confirm", outcome: "profile", asked: 2,
    });

    const corrected = await makeBot("Correction Wins");
    // M303 withdrew the trading profile; any shipped single-topic profile other than meal planning serves as the first answer
    await say(corrected, "research");
    const beforeCorrection = (await openCardOf(corrected.threadId)).intake!.candidate!;
    expect(beforeCorrection, "the first answer names a shipped profile").toBeDefined();
    await say(corrected, "Actually, I mean meal planning");
    const afterCorrection = (await openCardOf(corrected.threadId)).intake!;
    expect(afterCorrection).toMatchObject({ step: "confirm", outcome: "profile", asked: 2 });
    expect(afterCorrection.candidate!.slug).not.toBe(beforeCorrection.slug);
  });

  it("never asks a third question, whatever the second answer is", async () => {
    const bot = await makeBot("Nothing To Say");
    expect((await say(bot, EMPTY_ANSWER)).response.status).toBe(202);
    const second = await openCardOf(bot.threadId);
    expect(second.intake!.step).toBe("narrow");
    expect(second.intake!.asked).toBe(2);

    expect((await say(bot, "dunno")).response.status).toBe(202);

    const messages = await transcript(bot.threadId);
    const cards = intakeCards(messages);
    // Two questions were asked and the third turn is a decision, not a
    // question. `asked` never leaves {1, 2}, on any card, ever.
    expect(cards.filter((card) => card.intake!.step !== "confirm")).toHaveLength(2);
    for (const card of cards) expect([1, 2]).toContain(card.intake!.asked);
    expect(openQuestion(messages)!.card!.intake!.step).toBe("confirm");
  });

  it("reaches general chat as an outcome, and stops there", async () => {
    const bot = await makeBot("General Is Fine");
    await say(bot, EMPTY_ANSWER);
    await say(bot, "dunno");

    const card = await openCardOf(bot.threadId);
    expect(card.intake).toMatchObject({ step: "confirm", outcome: "general" });
    // general chat installs nothing, so it carries no candidate at all
    expect(card.intake!.candidate).toBeUndefined();
    expect(card.options).toEqual([...intakeChips("confirm-general")]);

    const messageId = await openIdOf(bot.threadId);
    const closed = await close(bot, messageId, "general");
    expect(closed.status).toBe(202);

    const messages = await transcript(bot.threadId);
    // the accept chip is recorded by POSITION, off the card's own options
    const settled = messages.find((message) => message.id === messageId)!.card!;
    expect(settled.answered).toBe(intakeChips("confirm-general")[0]);
    // one closing line from the bot, and then nothing left to answer
    expect(messages.at(-1)!.role).toBe("bot");
    expect(messages.at(-1)!.kind).toBe("text");
    expect(openQuestion(messages)).toBeNull();
  });

  it("opens the library as its own outcome, without installing anything", async () => {
    const bot = await makeBot("Show Me The Library");
    await say(bot, EMPTY_ANSWER);
    await say(bot, "dunno");
    const card = await openCardOf(bot.threadId);
    expect(card.intake).toMatchObject({ step: "confirm", outcome: "general" });

    const messageId = await openIdOf(bot.threadId);
    expect((await close(bot, messageId, "library")).status).toBe(202);

    const messages = await transcript(bot.threadId);
    // the second chip, by position, and a closing line of its own
    expect(messages.find((message) => message.id === messageId)!.card!.answered).toBe(
      intakeChips("confirm-general")[1],
    );
    expect(messages.at(-1)!.kind).toBe("text");
    expect(openQuestion(messages)).toBeNull();
    // the library is a place to look, not an install
    expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills).toEqual([]);
  });

  it("answers an already-answered card once and only once", async () => {
    const bot = await makeBot("Double Press");
    const { messageId } = await say(bot, EMPTY_ANSWER);
    const afterFirst = await transcript(bot.threadId);

    const again = await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, text: EMPTY_ANSWER });
    expect(again.status).toBe(409);
    // the renderer shows this string to a person as it stands
    expect(typeof again.body.error).toBe("string");
    expect(again.body.error).toMatch(/already answered/);
    expect(await transcript(bot.threadId)).toHaveLength(afterFirst.length);

    // the same guard on the outcome form
    const outcomeAgain = await close(bot, messageId, "general");
    expect(outcomeAgain.status).toBe(409);
    expect(await transcript(bot.threadId)).toHaveLength(afterFirst.length);
  });

  it("never renames the bot and never installs anything, even on 'profile'", async () => {
    const bot = await makeBot("Named By The Person");
    await say(bot, FIRM_ANSWER);
    const card = await openCardOf(bot.threadId);
    const candidate = card.intake!.candidate as IntakeCandidate;
    // the proposal is for a differently-named profile, so a rename would show
    expect(candidate.name).not.toBe(bot.name);

    const messageId = await openIdOf(bot.threadId);
    expect((await close(bot, messageId, "profile")).status).toBe(202);

    const after = (await api("GET", "/api/bots?messages=0")).body.bots.find(
      (entry: { id: string }) => entry.id === bot.id,
    );
    // rename: false, pinned. The install itself belongs to the desktop-gated
    // assistant-profile route, which this route must never stand in for.
    expect(after.name).toBe("Named By The Person");
    expect((await api("GET", `/api/bots/${bot.id}/skills`)).body.skills).toEqual([]);
    // and the closing line names the profile the person accepted
    const messages = await transcript(bot.threadId);
    expect(messages.at(-1)!.text).toContain(candidate.name);
    expect(openQuestion(messages)).toBeNull();
  });

  it("builds every two-chip card through the shared helper, in the helper's order", async () => {
    // The renderer maps intake chips BY INDEX. A pair written by hand in the
    // wrong order records "set this up" as a refusal, silently, with nothing
    // thrown on either side of the seam — so the order is pinned against the
    // helper rather than against two strings written out again here.
    const confirming = await makeBot("Chip Order Confirm");
    await say(confirming, FIRM_ANSWER);
    expect((await openCardOf(confirming.threadId)).options).toEqual([...intakeChips("confirm-profile")]);

    const checking = await makeBot("Chip Order Check");
    await say(checking, THIN_ANSWER);
    expect((await openCardOf(checking.threadId)).options).toEqual([...intakeChips("narrow-check")]);

    const general = await makeBot("Chip Order General");
    await say(general, EMPTY_ANSWER);
    await say(general, "dunno");
    expect((await openCardOf(general.threadId)).options).toEqual([...intakeChips("confirm-general")]);

    const forked = await makeBot("Chip Order Pick");
    await say(forked, FORKED_ANSWER);
    const pick = await openCardOf(forked.threadId);
    expect(pick.intake!.step).toBe("narrow");
    const choices = pick.intake!.choices!;
    expect(choices).toHaveLength(2);
    expect(pick.options).toEqual([...intakeNarrowPickChips(choices[0]!, choices[1]!)]);
    // four conversations in one test, and the first intake answer in the
    // process pays for the cold pass over the whole skills library
  });

  it("writes no chip label of its own into the server source", async () => {
    // The behavioural check above passes just as happily if a call site
    // inlines the pair in the RIGHT order today and someone swaps it
    // tomorrow. This is the check that keeps the helper the only source: the
    // fixed labels live in shared/intake-turn.ts, so the server must not
    // contain one.
    const source = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
    const labels = (["narrow-check", "confirm-profile", "confirm-general"] as const).flatMap((kind) => [
      ...intakeChips(kind),
    ]);
    expect(labels.length).toBe(6);
    for (const label of labels) expect(source).not.toContain(label);
  });

  it("resolves a narrow-check by POSITION, both ways", async () => {
    const accepting = await makeBot("Narrow Accept");
    await say(accepting, THIN_ANSWER);
    const offered = (await openCardOf(accepting.threadId)).intake!.candidate!;
    await say(accepting, intakeChips("narrow-check")[0]);
    const accepted = await openCardOf(accepting.threadId);
    expect(accepted.intake).toMatchObject({ step: "confirm", outcome: "profile", asked: 2 });
    expect(accepted.intake!.candidate!.slug).toBe(offered.slug);

    const declining = await makeBot("Narrow Decline");
    await say(declining, THIN_ANSWER);
    await say(declining, intakeChips("narrow-check")[1]);
    const declined = await openCardOf(declining.threadId);
    expect(declined.intake).toMatchObject({ step: "confirm", outcome: "general" });
    expect(declined.intake!.candidate).toBeUndefined();
  });

  it("refuses a body that names no open question", async () => {
    const bot = await makeBot("Bad Bodies");
    const messageId = await openIdOf(bot.threadId);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId })).status).toBe(400);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, text: "  " })).status).toBe(400);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, outcome: "nope" })).status).toBe(400);
    // an open question is not a confirm card, so it takes no outcome
    expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId, outcome: "profile" })).status).toBe(400);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, { messageId: "nope", text: "x" })).status).toBe(404);
    expect((await api("POST", "/api/bots/not-a-bot/intake", { messageId, text: "x" })).status).toBe(404);
    // and none of that spent the question
    expect((await openCardOf(bot.threadId)).intake!.step).toBe("open");
  });

  it("offers the shipped Home Planner playbook through ordinary conversational discovery", async () => {
    const bot = await makeBot("Household helper");
    expect((await say(bot, "Home Planner for household tasks and appointments")).response.status).toBe(202);
    const card = await openCardOf(bot.threadId);
    const candidates = [card.intake?.candidate, ...(card.intake?.choices ?? [])];
    const offered = candidates.find(candidate => candidate?.slug === "starter-personal-home");
    expect(offered).toMatchObject({ slug: "starter-personal-home", profileReviewHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: { id: string }) => entry.id === bot.id);
    expect(current).toMatchObject({ id: bot.id, name: "Household helper", threadId: bot.threadId });
    expect(current.playbooks ?? []).toEqual([]);
  });

  it.each(["cowork", "starter-personal-home"])("adapts a reviewed one-bot playbook package without flattening a team: %s", async (slug) => {
    const bot = await makeBot("Keep this name");
    // the roster leaves playbooks out (rc11); the record route carries them
    const before = (await api("GET", `/api/bots/${bot.id}`)).body.bot;
    const catalog = await api("GET", "/api/team-library/catalog");
    const cowork = catalog.body.teams.find((entry: { slug: string }) => entry.slug === slug);
    expect(cowork).toMatchObject({ members: 1, adaptable: true, playbooks: expect.any(Array) });
    expect(cowork.profileReviewHash).toMatch(/^[a-f0-9]{64}$/);

    const legacy = await desktopApi("POST", `/api/bots/${bot.id}/assistant-profile`, { slug, rename: false });
    expect(legacy.status).toBe(200);
    expect(legacy.body.playbooks).toEqual([]);
    expect((await api("GET", `/api/bots/${bot.id}`)).body.bot.playbooks).toEqual(before.playbooks);

    const applied = await desktopApi("POST", `/api/bots/${bot.id}/assistant-profile`, {
      slug, rename: false, profileReviewHash: cowork.profileReviewHash,
    });
    expect(applied.status).toBe(200);
    expect(applied.body.bot).toMatchObject({ id: bot.id, name: "Keep this name" });
    expect(applied.body.playbooks.length).toBeGreaterThan(0);
    const after = (await api("GET", `/api/bots/${bot.id}`)).body.bot;
    expect(after).toMatchObject({ id: before.id, name: before.name, threadId: before.threadId });
    expect(after.chiefOfStaff).toBe(before.chiefOfStaff);
    expect(after.playbooks).toMatchObject(applied.body.playbooks);

    const repeated = await desktopApi("POST", `/api/bots/${bot.id}/assistant-profile`, {
      slug, rename: false, profileReviewHash: cowork.profileReviewHash,
    });
    expect(repeated.status).toBe(200);
    expect((await api("GET", `/api/bots/${bot.id}`)).body.bot.playbooks).toEqual(after.playbooks);

    expect((await desktopApi("POST", `/api/bots/${bot.id}/assistant-profile`, {
      slug, rename: false, profileReviewHash: "0".repeat(64),
    })).status).toBe(409);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/assistant-profile`, {
      slug: "starter-business-team", rename: false,
    })).status).toBe(422);
  });

  // ── M1 ──────────────────────────────────────────────────────────────
  //
  // "the first message to a new bot is treated as its intake answer, the
  // request is dropped, and it can suggest an absurd profile" — the 0.1.56
  // Mac customer test, verbatim, including the sentence that reproduced it.
  //
  // Two separate defects wear one bug number and each is pinned on its own
  // here, because fixing either alone still leaves a person worse off than
  // having no setup conversation at all:
  //
  //   THE REQUEST WAS DROPPED. The composer sent a typed answer to the intake
  //   route INSTEAD of to the bot, so whatever the first message was, it was
  //   read as an answer to "What do you actually want me for?" and never run.
  //
  //   THE PROFILE WAS ABSURD. `game-3d`'s curated terms carry `file` and
  //   `containing`, from its own summary, and two ordinary words out of ten
  //   were enough to confirm a Three.js game generator for a request about a
  //   prices file.
  describe("M1: a first message is a request, not an answer", () => {
    /** The exact sentence from the repro. */
    const REQUEST = 'Save a file named notes/prices.md containing the line "Croissant 3.50". Then say done.';

    it("runs the turn, with the opening question still on the table", async () => {
      const bot = await makeBot("Nova");
      // The question really is open: this is the state M1 happens in.
      const question = await openIdOf(bot.threadId);
      expect((await openCardOf(bot.threadId)).intake).toMatchObject({ step: "open", asked: 1 });

      // THE SEND, exactly as the composer makes it: the ordinary chat route,
      // question or no question. The fixture engine's launch dump is the
      // proof — it carries the prompt the engine was actually given.
      const turn = await startInternalFixtureTurn(bot.id, undefined, REQUEST);
      try {
        expect(JSON.stringify(turn.dump.prompt)).toContain("notes/prices.md");
        expect(JSON.stringify(turn.dump.prompt)).toContain("Croissant 3.50");
      } finally {
        await stopFixtureTurn(bot.id, turn, bot.threadId);
      }

      // AND THE SETUP CONVERSATION IS TOLD, second, the way the composer tells
      // it. It listens: it records the answer, it does not repeat the person's
      // words, and — the catalogue having nothing confident to say about a
      // prices file — it says nothing.
      const heard = await desktopApi("POST", `/api/bots/${bot.id}/intake`, {
        messageId: question, text: REQUEST, alongside: true,
      });
      expect(heard.status, JSON.stringify(heard.body)).toBe(202);

      const after = await transcript(bot.threadId);
      expect(after.filter((message) => message.role === "user" && message.text === REQUEST)).toHaveLength(1);
      // Nothing left to answer, and no second question or verdict appended.
      expect(openQuestion(after)).toBeNull();
      expect(intakeCards(after).map((entry) => entry.intake?.step)).toEqual(["open"]);
      expect(intakeCards(after)[0]).toMatchObject({ answered: REQUEST });
    });

    it("never names 3D Star Adventure for a request about a prices file", async () => {
      // THE ROUTE AND THE CATALOGUE THE APP SHIPS. `profile.slug` was
      // "game-3d" here; the confidence floor is what stops it.
      const suggested = await api("GET", `/api/library/suggest?q=${encodeURIComponent(REQUEST)}`);
      expect(suggested.status).toBe(200);
      expect(suggested.body.profile?.slug).not.toBe("game-3d");

      // And the same sentence through the CONVERSATION's own classifier,
      // which reads the whole catalogue rather than a bm25 top-8: a fresh
      // bot answering with it is offered no profile at all.
      const bot = await makeBot("Second Nova");
      const question = await openIdOf(bot.threadId);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, {
        messageId: question, text: REQUEST, alongside: true,
      })).status).toBe(202);
      const cards = intakeCards(await transcript(bot.threadId));
      expect(cards.flatMap((entry) => entry.intake?.candidate ? [entry.intake.candidate.slug] : [])).toEqual([]);
    });

    it("the soft case is answered by the bot, not by a second question", async () => {
      // "Reply with one short sentence: what is the capital of Australia?"
      // came back as another intake question instead of the answer.
      const soft = "Reply with one short sentence: what is the capital of Australia?";
      const bot = await makeBot("Third Nova");
      const question = await openIdOf(bot.threadId);
      const turn = await startInternalFixtureTurn(bot.id, undefined, soft);
      try {
        expect(JSON.stringify(turn.dump.prompt)).toContain("capital of Australia");
      } finally {
        await stopFixtureTurn(bot.id, turn, bot.threadId);
      }
      expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, {
        messageId: question, text: soft, alongside: true,
      })).status).toBe(202);
      // No follow-up question, and no "Fine, general it is" either.
      const after = await transcript(bot.threadId);
      expect(intakeCards(after).map((entry) => entry.intake?.step)).toEqual(["open"]);
      expect(after.some((message) => message.text?.startsWith("Fine, general it is"))).toBe(false);
    });

    it("a confirm card is not spent by a request that has nothing to do with it", async () => {
      // The same bug one turn later. A person who answers the opening
      // question, is offered a profile, and then asks for something else must
      // get the something else — and must not lose the offer, which is a
      // decision they have not made yet.
      const bot = await makeBot("Fourth Nova");
      await say(bot, FIRM_ANSWER);
      const offer = await openCardOf(bot.threadId);
      expect(offer.intake).toMatchObject({ step: "confirm", outcome: "profile" });
      const offerId = await openIdOf(bot.threadId);

      const heard = await desktopApi("POST", `/api/bots/${bot.id}/intake`, {
        messageId: offerId, text: REQUEST, alongside: true,
      });
      expect(heard.status).toBe(202);

      const after = await transcript(bot.threadId);
      // The offer is untouched and still pressable.
      expect(openQuestion(after)?.id).toBe(offerId);
      expect(after.find((message) => message.id === offerId)?.card?.answered).toBeUndefined();
      // Nothing was said over the top of it, and the request is not recorded
      // here — the chat route carries that.
      expect(after.some((message) => message.text?.startsWith("Fine, general it is"))).toBe(false);
      expect(after.some((message) => message.role === "user" && message.text === REQUEST)).toBe(false);
    });

    it("still offers a profile alongside, when the catalogue has one to name", async () => {
      // THE FEATURE IS NOT DELETED. A person whose first message really is
      // about one thing gets their turn AND the offer.
      const bot = await makeBot("Fifth Nova");
      const question = await openIdOf(bot.threadId);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/intake`, {
        messageId: question, text: FIRM_ANSWER, alongside: true,
      })).status).toBe(202);
      const after = await transcript(bot.threadId);
      expect(openQuestion(after)?.card?.intake).toMatchObject({ step: "confirm", outcome: "profile" });
      // Still without repeating the person's words: the chat route has them.
      expect(after.filter((message) => message.role === "user" && message.text === FIRM_ANSWER)).toHaveLength(0);
    });
  });
}, 120_000);
