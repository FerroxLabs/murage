import { describe, expect, it } from "vitest";

import { fluxRecommendation } from "@/components/FirstRunFluxCard";
import {
  FIRST_RUN_BRIEF_TIME,
  FIRST_RUN_COPY,
  botsEyebrowLine,
  briefButtonLabel,
  briefSavedLine,
  probeLine,
  clockLabel,
  foundAgentsLine,
  greetingLine,
  joinNames,
} from "./first-run-copy";
import { sellsOnPrice } from "./first-run-copy-rules";
import { firstRunAssembledStrings, firstRunStoredStrings } from "./first-run-surfaces";

/**
 * THE COPY GATE.
 *
 * Every string a person can read during the first run obeys rules the product
 * owner has rejected work over, so the rules are checked over ALL of it at
 * once rather than argued about per pull request. A rule that lives only in a
 * brief is a rule that comes back.
 *
 * IT WALKED ONE FILE AND CALLED IT "EVERY STRING". `FIRST_RUN_COPY` is not
 * the whole first run: `SETUP_CARD_COPY` in server/setup-conversation.ts is
 * the title and subtitle of every card the Chief puts in the thread, and no
 * house rule reached it. "Talk to me and I will answer out loud." on the jobs
 * card passed 244 tests. The surfaces are registered in
 * src/lib/first-run-surfaces.ts now, the gate walks the register, and
 * first-run-surfaces.test.ts fails any module in the area that holds prose
 * and has not joined it.
 */
const readable = firstRunStoredStrings();
const assembled = firstRunAssembledStrings();

const everything = [...readable, ...assembled];

/** The news signup line on the hello card: mail from Murage to the person, not from a bot. */
const NEWS_SIGNUP_LEAD = "FIRST_RUN_COPY.hello.welcome.lead";

describe("first run copy: the house rules", () => {
  it("has strings to check at all", () => {
    expect(readable.length).toBeGreaterThan(40);
  });

  it("never uses an em dash", () => {
    for (const { path, text } of everything) {
      expect.soft(`${path}: ${text}`).not.toContain("—");
    }
  });

  it("never uses an en dash as punctuation", () => {
    for (const { path, text } of everything) {
      expect.soft(`${path}: ${text}`).not.toContain("–");
    }
  });

  it("never names the connected app broker", () => {
    for (const { path, text } of everything) {
      expect.soft(`${path}: ${text}`.toLowerCase()).not.toContain("composio");
    }
  });

  it("never sells on price", () => {
    // ONE RULE, IMPORTED. It used to be this pattern hand-copied into three
    // test files; `pay` was added to this copy after it shipped and to
    // neither of the others, so the rule was fixed in one place of three.
    // first-run-copy-rules.ts is the rule now and nothing here holds a copy.
    for (const { path, text } of everything) {
      const hit = sellsOnPrice(text);
      expect.soft(hit ? `${path}: ${hit} in "${text}"` : null).toBeNull();
    }
  });

  it("never states a model count", () => {
    // A live app count may name apps. A figure attached to models is the claim that was rejected.
    for (const { path, text } of everything) {
      for (const match of text.matchAll(/(\d[\d,]*)\s*\+/g)) {
        const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 12);
        expect.soft(`${path}: ${match[0]}${tail}`, `${path}: ${text}`).toMatch(/\d[\d,]*\s*\+\s*apps\b/);
      }
      expect.soft(`${path}: ${text}`).not.toMatch(/\d[\d,]*\s*\+?\s*(of the |latest |ai )*models/i);
    }
  });

  it("never frames the first run as school", () => {
    const banned = /\b(lesson|lessons|exercise|exercises|quiz|quizzes|assignment|assignments|homework|curriculum|tutorial)\b/i;
    // The hello card lead names what Murage news carries (Sean's wording,
    // 10-26): "tutorial" there is the newsletter's content, not the first run.
    for (const { path, text } of everything.filter(({ path }) => path !== NEWS_SIGNUP_LEAD)) {
      const hit = banned.exec(text);
      expect.soft(hit ? `${path}: ${hit[0]}` : null).toBeNull();
    }
  });

  it("never describes a capability as a limit", () => {
    const banned = /\b(i can never|i cannot|i can't|i am not allowed|i am unable|never able to)\b/i;
    for (const { path, text } of everything) {
      const hit = banned.exec(text);
      expect.soft(hit ? `${path}: ${hit[0]}` : null).toBeNull();
    }
  });

  // THE CEILING THAT WAS STATED AT THE TOP OF THE FILE AND ASSERTED NOWHERE.
  //
  // "Three sentences is the ceiling for a card body" has been in the rule
  // list the whole time with nothing behind it, which is how a rule that
  // lives only in a comment ends: everything else on the list got a test and
  // this one got a promise. It applies to every string, not just the fields
  // named `body`, because the renderer sets `second` and `third` and a row's
  // `why` as their own lines and a person reads them the same way. Four
  // sentences on a card is the paragraph this flow was re-cut to get rid of.
  function sentences(text: string): number {
    return text
      // A decimal point, a version and a time are not ends of sentences: an
      // end is punctuation with whitespace or nothing after it.
      .split(/[.!?]+(?=\s|$)/)
      .filter((part) => part.trim().length > 0).length;
  }

  it("keeps every line to the three sentence ceiling", () => {
    for (const { path, text } of everything) {
      const count = sentences(text);
      expect.soft(count > 3 ? `${path}: ${count} sentences in "${text}"` : null).toBeNull();
    }
  });

  // ONE NAMED EXEMPTION, AND ONLY ONE.
  //
  // The rule is that the flow does not hand somebody a signpost instead of
  // doing the thing. It is about the PATH THROUGH: every step the Chief asks
  // for, it also carries out, in the conversation, which is the whole point
  // of this release and what the modal it replaced got wrong.
  //
  // It is not a ban on the word. Somebody who has just declined the key on a
  // machine with nothing on it has deliberately stepped off that path, and
  // the two ways back, their own endpoint or a local model, genuinely live in
  // Settings and have no in-chat flow yet. Refusing to say so would not keep
  // them out of Settings; it would only stop them finding the thing that
  // rescues them. When that walk-through exists in the chat, this exemption
  // goes with it.
  const SETTINGS_EXEMPT = new Set(["FIRST_RUN_COPY.flux.no-key.secondBare"]);

  it("never sends the person to Settings on the way through", () => {
    for (const { path, text } of everything) {
      if (SETTINGS_EXEMPT.has(path)) continue;
      expect.soft(`${path}: ${text}`).not.toMatch(/\bsettings\b/i);
    }
  });

  it("keeps that exemption down to the branch it was written for", () => {
    // A growing list here is the rule quietly being repealed.
    expect(SETTINGS_EXEMPT.size).toBe(1);
    for (const path of SETTINGS_EXEMPT) {
      expect(everything.some((entry) => entry.path === path), `${path} no longer exists`).toBe(true);
    }
  });
});

describe("first run copy: the things the flow promises", () => {
  // Full access deletes an ordinary folder without asking (server/capability-code-agreement-1027.test.ts), so the Chief never says it asks first.
  it("names only what the Chief asks about at Full access", () => {
    expect(FIRST_RUN_COPY.hire.lead).toContain("I normally ask before messaging someone new or posting in public.");
    expect(FIRST_RUN_COPY.hire.lead).not.toMatch(/always ask|delet/);
  });

  // THIS ASSERTED ON STRINGS NOBODY COULD READ, AND THAT IS WHY THEY WERE
  // STILL THERE.
  //
  // It checked `flux.key.body`, `.second` and `.third`: the three-sentence
  // version of this card, which the approved flow replaced with a heading, a
  // lead and six rows. The same commit that stopped rendering them marked
  // them SUPERSEDED and left them in, and this test then held them alive,
  // house rules and all, for a card no person reaches. Prose pinned to dead
  // prose. The strings are deleted and the order is now asserted on
  // `features`, which is what the card actually renders (one after the
  // other, checked as rendered in FirstRunCard.test.ts).
  it("leads the Flux Router card with routing, then apps, then media", () => {
    const flux = FIRST_RUN_COPY.flux.key;
    const order = flux.features.map((row) => row.id);
    expect(order[0], "routing does not lead the card").toBe("routing");
    expect(order[1], "the apps do not follow routing").toBe("apps");
    // Pictures and dictation are the media rows (§1.5: four rows), and they
    // come after the routing and apps claims rather than in front of them.
    expect(order).toEqual(["routing", "apps", "pictures", "dictation"]);
    const apps = flux.features.find((row) => row.id === "apps")!;
    // MAIN RULING 2026-11-14 copy-consist: use count-free copy until the catalog loads.
    expect(apps.title).toContain("Connected apps");
    for (const named of ["Gmail", "Slack", "Notion", "GitHub"]) expect(apps.body).toContain(named);
    expect(flux.features.some((row) => /all the latest/i.test(row.body))).toBe(true);
    expect(flux.recommendation.toLowerCase()).toContain("recommended");
  });

  // THIS CARD MUST NOT PROMISE SPEECH, AND THE OLD ASSERTION DEMANDED IT.
  //
  // The line above used to read /pictures.*voice.*transcription/, so the test
  // was not guarding the copy, it was enforcing an untrue claim: Flux Router
  // exposes transcription at POST /v1/audio/transcriptions and NOTHING ELSE.
  // There is no /v1/audio/speech, no voice ids, no passthrough — stated at
  // the top of server/voice/flux-voice.ts, and src/lib/flux-invite.ts had
  // already refused to sell speech on this key for the same reason.
  //
  // Murage does speak, through ElevenLabs on the person's own credential or
  // the free OS voices. That is a different key and a different card. A
  // person who pays for Flux Router expecting their assistant to talk back
  // has been mis-sold, so the word is banned here rather than merely absent.
  //
  // IT WAS WRITTEN AGAINST FOUR FIELDS BY HAND, AND THE CLAIM IT EXISTS TO
  // STOP WAS SHIPPING ONE LINE BELOW THEM. `recommendationBonus` sold
  // "pictures and voice" on the same card, outside the whitelist, and the
  // audit found it rather than the test. So the walk is the whole file now:
  // every string a person can read during the first run, plus every sentence
  // the module assembles at render time. A hand-picked list of fields is a
  // list that goes stale the first time somebody adds a field.
  // AND NARROWED, ONCE, ON A RULING, TO THE ROW THAT ADMITS IT IS NOT READY.
  //
  // The owner: "voice mode is coming so you can have it as coming soon and
  // then we flick it over when it's available." Deleting the test to make room
  // for that row is the move this branch has regretted four times, so it is
  // not deleted and it is not loosened by hand. The exemption is DERIVED from
  // the data: a row is allowed to mention speech only when it declares, in the
  // copy itself, either that it is not live yet or that it is transcription.
  //
  // The property this now asserts is the stronger one: a row that mentions
  // speech is either marked coming-soon, or it is transcription. Writing "talk
  // to me" onto an unmarked row still fails. Writing it onto the transcription
  // row still fails, because a row that claims to be transcription may not
  // then promise an answer out loud.
  // `speak up` is carved out, and it is the only carve-out. It is the idiom
  // for raising a matter ("keep an eye on one thing and speak up when it
  // changes", on the more-routines card), not a claim that anything is said
  // out loud. Every other spelling of speech stays banned, and a sentence
  // that really did promise synthesis alongside it would still be caught by
  // `out loud`, `aloud`, `voice`, `talk back` or `speak to you`.
  const SPEECH = /\b(?:voice|speaks?(?!\s+up\b)|spoken|read (?:it )?aloud|out loud|text to speech|talk to me|talk back|speak to you)\b/i;
  /**
   * WHAT A ROW CLAIMING TO BE TRANSCRIPTION IS ENTITLED TO DESCRIBE: the
   * PERSON talking. That is the whole of what the key does, so "say it out
   * loud" and "talk instead of type" are true and have to stay sayable.
   *
   * THE SECOND REGEX WAS THE FIRST ONE WITH `out loud` DELETED, which is how
   * a rule dies. It meant the one phrase the row is allowed to use bought the
   * row a blanket exemption from the phrase, and "say it out loud, and it
   * answers you out loud as well" went straight through it: a synthesis claim
   * on a key with no synthesis endpoint, which is the exact false claim that
   * has already shipped once and been enforced backwards by a test once.
   *
   * So there is ONE speech regex now, and the exemption is a narrow strip
   * rather than a hole in the pattern: the user-speaking clauses below are
   * removed from the row and the FULL regex is run over what is left. The row
   * may say the person talks; every other mention of speech on it, wherever
   * in the sentence it sits and whoever it is about, still fails.
   */
  const YOU_SPEAKING =
    /\b(?:say|says|saying|said|talk|talks|talking|speak|speaks|speaking|dictate|dictates|dictating)\b(?:\s+(?:it|this|that|them))?\s+(?:out loud|aloud|instead of typ\w+|into\b[^.,;]*)/gi;

  const features = FIRST_RUN_COPY.flux.key.features;
  const declared = new Set(
    features.flatMap((row, index) =>
      row.state === "coming-soon" || row.speech !== undefined
        ? [`FIRST_RUN_COPY.flux.key.features[${index}].title`, `FIRST_RUN_COPY.flux.key.features[${index}].body`]
        : [],
    ),
  );

  // Flux Router's web search comes back without source links for now, so
  // the research job may not promise where each thing came from.
  it("does not promise sources for a web search", () => {
    for (const { path, text } of everything) {
      const hit = /\b(sources?|citations?|cites?|where each thing came from)\b/i.exec(text);
      expect.soft(hit ? `${path}: "${text}"` : null, "promises sources Flux search does not return yet").toBeNull();
    }
  });

  it("never sells speech anywhere in the first run", () => {
    for (const { path, text } of everything) {
      if (declared.has(path)) continue;
      const hit = SPEECH.exec(text);
      expect.soft(
        hit ? `${path}: "${hit[0]}" in "${text}"` : null,
        "sells speech on a key that cannot synthesise it",
      ).toBeNull();
    }
  });

  it("lets a row mention speech only by declaring which kind it is", () => {
    // The exemption is not a list anybody edits. It is the `state` and
    // `speech` fields on the row, which the card RENDERS: a coming-soon row
    // carries the pill, so a row cannot buy itself the exemption without also
    // telling the person it is not ready.
    const speaking = features.filter((row) => SPEECH.test(`${row.title} ${row.body}`));
    expect(speaking.length).toBeGreaterThan(0);
    for (const row of speaking) {
      expect.soft(
        row.state === "coming-soon" || row.speech !== undefined,
        `"${row.title}" mentions speech without saying which half it is or that it is not built yet`,
      ).toBe(true);
    }
  });

  it("says talking instead of typing works now, and not coming soon", () => {
    // 1.0.12 §1.5 folds voice into one row, "Talk instead of type". It is
    // live, it is transcription, and it never says soon.
    const talk = features.find((row) => row.id === "dictation");
    expect(talk).toMatchObject({ state: "live", speech: "transcription" });
    expect(talk!.body).not.toMatch(/soon/i);
    expect(features.some((row) => row.id === "voice"), "the 1.0.12 card has four rows").toBe(false);
  });

  it("will not let a transcription row promise an answer out loud", () => {
    // Flux Router transcribes at POST /v1/audio/transcriptions and has no
    // synthesis endpoint at all. "You talk, it types" is the whole claim, and
    // a row that quietly grew into "talk to me" would be the shipped false
    // claim arriving through the exemption door.
    for (const row of features.filter((one) => one.speech === "transcription")) {
      // What the person does is struck out; what is left is what the row says
      // about anything else, and a transcription row may say nothing else
      // about speech at all.
      const rest = `${row.title} ${row.body}`.replace(YOU_SPEAKING, " ");
      const hit = SPEECH.exec(rest);
      expect.soft(
        hit ? `"${row.title}": "${hit[0]}" in "${row.title} ${row.body}"` : null,
        `"${row.title}" promises speech back on a key that cannot synthesise it`,
      ).toBeNull();
      expect.soft(row.state, `"${row.title}" is transcription, which works today`).toBe("live");
    }
  });

  it("keeps every Flux claim to something that stops working without the key", () => {
    // Routines, teams and memory are NOT Flux features. Memory is built into
    // Murage, any enabled engine with `extractMemory` is eligible, and
    // routines contain zero Flux references. That mistake has been made five
    // times. The test is "does this stop working without the key".
    for (const row of features) {
      expect.soft(`${row.title} ${row.body}`, `"${row.title}" claims something Flux does not do`)
        .not.toMatch(/\b(routine|routines|memory|remembers?|team|teammate|crew)\b/i);
    }
  });

  // WHAT THE APPROVAL SYSTEM CAN KEY IS THE CEILING ON WHAT THE COPY MAY
  // PROMISE, AND THIS TEST USED TO REQUIRE A SENTENCE THAT BROKE IT.
  //
  // It demanded, verbatim: "You approve, I send. Once you trust me with a
  // kind of email, I can send those myself." The second half is not true and
  // cannot be made true. A remembered approval is keyed by the WHOLE tool
  // name (`approvalKey`, server/auto-approve.ts: anything that is not a
  // command tool keys on the tool itself), and every connected-app call,
  // read or write, Gmail or Slack, arrives through one wrapper tool
  // (server/composio.ts). There is no key for "this kind of email", so a
  // grant can never be narrowed to one. That the two are inseparable is
  // asserted against the real function in
  // server/first-run-email-trust.test.ts; here the subject is the words.
  //
  // AND THE TEST WAS THE REASON THE WORDS COULD NOT BE FIXED. Pinning a
  // sentence cannot check anything: the sentence is whatever it says it is.
  // All a pin can do is fail the moment somebody corrects it, which is the
  // fifth time prose pinning has held a claim in place in this file and the
  // second time it held a FALSE one. So this asserts the property. Any
  // sentence at all is allowed, as long as approval comes before sending and
  // no grant is promised that the approval system could not key.
  const SENDS_MAIL = /\b(e-?mails?|mail|replies|reply)\b/i;
  const SENDING = /\bsend(?:s|ing)?\b/i;
  /** A grant narrowed to a subset of what one key covers. There is exactly
   *  one key for all of it, so any of these is a promise nothing can keep. */
  const NARROWER_THAN_KEYABLE =
    /\b(?:a|an|any|each|one|this|that|these|those|some|certain|particular)\s+(?:kind|kinds|type|types|sort|sorts|category|categories)\s+of\b/i;

  it("puts sending email behind approval wherever the flow mentions it", () => {
    // The hello card lead is Murage sending the person their setup guide
    // (server/news-signup.ts, single opt-in), not a bot sending mail for
    // them, so the approval rule is about something else.
    const sending = everything.filter(({ path, text }) =>
      path !== NEWS_SIGNUP_LEAD && SENDS_MAIL.test(text) && SENDING.test(text));
    // If this ever drops to nothing, the flow stopped talking about email
    // rather than the rule being satisfied, and the rule would be vacuous.
    expect(sending.length, "no email-sending copy left to check").toBeGreaterThan(0);
    for (const { path, text } of sending) {
      expect.soft(`${path}: ${text}`, `${path} talks about sending mail without approval first`)
        .toMatch(/\byou approve\b/i);
    }
  });

  it("never promises a grant narrower than the approval system can key", () => {
    for (const { path, text } of everything) {
      const hit = NARROWER_THAN_KEYABLE.exec(text);
      expect.soft(
        hit ? `${path}: "${hit[0]}" in "${text}"` : null,
        "promises a per-category grant; approvals are keyed by the whole tool",
      ).toBeNull();
    }
  });

  it("offers a job rather than a team on the closing card", () => {
    const next = FIRST_RUN_COPY.routines.next;
    const hire = next.more.find((offer) => /teammate/i.test(offer.label));
    expect(hire?.label).toBe("Hire your first teammate");
    for (const offer of [...next.work, ...next.more]) {
      expect.soft(offer.label).not.toMatch(/build a team/i);
      expect.soft(offer.say).not.toMatch(/build a team/i);
    }
  });

  // Backups are a smart default and never a step: nothing in the six-step
  // checklist is about them, and everything the flow says about them lives in
  // the one `backups` group under the closing card. The group has more than
  // one sentence because it tells the truth about two different machines, one
  // where backups are already running and one where they are not, and about
  // what happened after the press. What it must never do is become a step, or
  // turn up in the middle of the flow.
  it("keeps backups out of the steps, and in one place", () => {
    const mentions = readable.filter((entry) => /backup/i.test(entry.text));
    expect(mentions.length).toBeGreaterThan(0);
    for (const mention of mentions) {
      expect.soft(mention.path, `${mention.path} talks about backups outside the backups group`)
        .toMatch(/^FIRST_RUN_COPY\.backups\./);
    }
  });

  // WHAT THE BACKUP TAKES IS THE CEILING ON WHAT THE CARD MAY OFFER.
  //
  // The offer read "a private copy of everything on this computer, taken
  // fresh every day". The capture is Murage's own installation data and
  // nothing else: server/installation-fidelity-snapshot.ts walks the data
  // directory, keeps a named set of application roots and EXCLUDES the rest
  // by name, credentials and native custody and models and logs and browser
  // profiles among them. Documents, applications and working folders are not
  // in it. The card was parked and unreachable when the audit found this,
  // which is not a defence: the words were in the tree, the copy test walked
  // them, and an unreachable card is one render away from being reachable.
  //
  // The property is what the offer may CLAIM, not which sentence it uses: no
  // string in the flow may offer a copy of the machine, and the offer has to
  // name what it really takes rather than going vague to slip past the ban.
  it("never offers a backup wider than the installation it takes", () => {
    const WHOLE_MACHINE =
      /\b(?:everything|every file|all (?:your |the )?(?:files|data)|anything) (?:on|from) (?:this|your) (?:computer|machine|laptop|mac|pc|drive)\b|\byour (?:whole|entire) (?:computer|machine|laptop|drive)\b|\byour documents\b|\bhard drive\b/i;
    const backups = readable.filter((entry) => entry.path.startsWith("FIRST_RUN_COPY.backups."));
    expect(backups.length, "the backups group vanished").toBeGreaterThan(0);
    for (const { path, text } of backups) {
      const hit = WHOLE_MACHINE.exec(text);
      expect.soft(
        hit ? `${path}: "${hit[0]}" in "${text}"` : null,
        "offers a copy of the computer; the capture is the Murage installation",
      ).toBeNull();
    }
    // And it says what it does take, so "a private copy, taken fresh every
    // day" cannot pass the ban by naming nothing at all.
    const offer = FIRST_RUN_COPY.backups.offer;
    for (const named of [/\bbots\b/i, /\broutines\b/i]) {
      expect.soft(offer, "the offer does not name what is in the backup").toMatch(named);
    }
  });

  // A CROWD IS COUNTED, NOT REMEMBERED.
  //
  // "Two bots" was written as a literal twice: on the job row offered before
  // anything is installed, and as `botsEyebrowMany` on the crew screen. Both
  // were claims about `starter-solo-business.json` rather than readings of
  // it, and the second one rendered directly above the names, so a package
  // that grew a third bot would have said "Two bots" over three of them.
  //
  // The eyebrow now counts what `businessResult` was handed. Nothing else in
  // the flow states a number of bots at all, because nothing else in the
  // flow has the package in front of it when it renders.
  it("never states a crew size the screen has not counted", () => {
    const counting = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+bots?\b/i;
    // The two eyebrow pieces are the counter's own words and are excluded by
    // path, not by a list of sentences: "One bot" is chosen only when the
    // reading says one.
    for (const { path, text } of readable.filter((entry) => !/\.botsEyebrow\w*$/.test(entry.path))) {
      const hit = counting.exec(text);
      expect.soft(hit ? `${path}: ${hit[0]} in "${text}"` : null, "claims a crew size").toBeNull();
    }
  });

  it("counts the crew it is given, however big the package turns out to be", () => {
    expect(botsEyebrowLine(1)).toBe("One bot");
    expect(botsEyebrowLine(2)).toBe("Two bots");
    // The one that mattered: a third bot changes the eyebrow rather than
    // leaving it saying two.
    expect(botsEyebrowLine(3)).toBe("Three bots");
    // A package with nothing in it still leaves words on the screen, and a
    // count past spelling out is a figure rather than a wrong word.
    expect(botsEyebrowLine(0)).toBe("No bots");
    expect(botsEyebrowLine(12)).toBe("12 bots");
  });

  it("never claims found engines on a bare machine", () => {
    expect(FIRST_RUN_COPY.agents.bare.body).not.toMatch(/found|connected them/i);
    expect(foundAgentsLine(["Claude Code", "Codex"])).toContain("Claude Code and Codex");
  });
});

// THE KEY CARD IS READ BY TWO PEOPLE IN DIFFERENT SITUATIONS.
//
// Murage ships the engine, not the brain. On a clean machine this key is what
// gives the engine something to think with, and calling it merely
// "recommended" is an understatement they discover one card later. On a
// machine that already had Claude Code or Codex, they are working already and
// telling them they NEED it would be false, and false in the way that reads
// as a sales pitch.
describe("what the key card claims, to whom", () => {
  const key = FIRST_RUN_COPY.flux.key;

  it("does not tell somebody who is already working that they need it", () => {
    expect(fluxRecommendation({ agents: [{ id: "claude" }] })).toBe(key.recommendationBonus);
    expect(key.recommendationBonus).toMatch(/optional/i);
    expect(key.recommendationBonus).not.toMatch(/\bneed\b|\brequired\b/i);
  });

  // Seen on Windows: an engine was listed but could not think, so the heading
  // said "Your bots need a brain first" and the line under it said "You are
  // already up and running". The heading reads `nothingToThinkWith`; this
  // line has to read the same answer, or the card contradicts itself.
  it("agrees with the heading when the machine has nothing to think with", () => {
    expect(fluxRecommendation({ agents: [{ id: "unusable" }], nothingToThinkWith: true })).toBe(key.recommendationBare);
    expect(fluxRecommendation({ agents: [], nothingToThinkWith: false })).toBe(key.recommendation);
  });

  it("does not undersell it to somebody who has nothing", () => {
    expect(fluxRecommendation({ agents: [] })).toBe(key.recommendationBare);
    expect(key.recommendationBare).not.toMatch(/optional/i);
  });

  // Linux customer pass, 0.1.60: nothing was found on the box, the person
  // connected Flux, and the card above then read "You are already up and
  // running". The only engine that could answer was the one Murage ships,
  // running on the key they had just pasted. Nothing of theirs was found.
  it("never says they were already running when only the shipped engine answers", () => {
    const shipped = { id: "fuigo", installed: false };
    expect(fluxRecommendation({ agents: [shipped], nothingToThinkWith: false })).toBe(key.recommendationBare);
    expect(fluxRecommendation({ agents: [shipped], signedOutAgents: [{ id: "claude" }], nothingToThinkWith: false })).toBe(key.recommendation);
    expect(fluxRecommendation({ agents: [shipped, { id: "codex", installed: true }], nothingToThinkWith: false })).toBe(key.recommendationBonus);
  });

  it("takes the milder claim when it cannot tell", () => {
    // The claim that is never wrong is the one to make with no answer yet.
    expect(fluxRecommendation(null)).toBe(key.recommendation);
    expect(fluxRecommendation({})).toBe(key.recommendation);
  });

  it("leads on routing in every version, and never counts models", () => {
    // `key.body` was three of these four, and `key.body` was not rendered.
    // The versions a person really reads are the two leads, the three
    // recommendations and the rows.
    const rendered = [
      key.lead, key.leadBare, key.recommendation, key.recommendationBare, key.recommendationBonus,
      ...key.features.flatMap((row) => [row.title, row.body]),
    ];
    for (const line of rendered) {
      expect.soft(line, line).not.toMatch(/\d+\s*\+?\s*models/i);
      expect.soft(line, line).not.toMatch(/composio/i);
    }
    expect(key.features[0].title).toMatch(/routing/i);
    expect(key.lead).toMatch(/best one/i);
    expect(key.features.some((row) => /all the latest/i.test(row.body))).toBe(true);
  });
});

// THE NO-KEY BRANCH IS NOT A DEAD END, AND MUST NOT READ LIKE ONE.
//
// The engine takes any OpenAI-style endpoint with a key, which is most of the
// industry, plus anything running on the machine itself. So "not now" always
// has a way on. What it must never do is tell somebody with nothing that they
// are carrying on with what is on their machine, because there is nothing on
// their machine and they would sit there believing they had chosen it.
describe("saying not now to the key", () => {
  const noKey = FIRST_RUN_COPY.flux["no-key"];

  it("does not claim there is something to carry on with when there is not", () => {
    expect(noKey.body).toMatch(/carry on/i);
    expect(noKey.bodyBare).not.toMatch(/carry on/i);
  });

  it("names a real way on, and does not promise a flow that does not exist", () => {
    expect(noKey.secondBare).toMatch(/openai/i);
    // No "I will walk you through it": nothing implements that walk yet, and
    // the whole point of this release is not promising what has not happened.
    expect(noKey.secondBare).not.toMatch(/walk you through|I will set (it|that) up/i);
  });
});

describe("first run copy: the sentence builders", () => {
  it("joins engine names the way a person would say them", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["  "])).toBe("");
    expect(joinNames(["Codex"])).toBe("Codex");
    expect(joinNames(["Claude Code", "Codex"])).toBe("Claude Code and Codex");
    expect(joinNames(["Claude Code", "Codex", "Fuigo"])).toBe("Fuigo, Claude Code and Codex");
    expect(joinNames(["Codex", "Flux Router", "Claude Code", "Fuigo"])).toBe("Flux Router, Fuigo, Codex and Claude Code");
  });

  it("says a time out loud rather than in 24 hour clock", () => {
    expect(clockLabel("07:00")).toBe("7:00 am");
    expect(clockLabel("00:30")).toBe("12:30 am");
    expect(clockLabel("12:00")).toBe("12:00 pm");
    expect(clockLabel("18:30")).toBe("6:30 pm");
    // Nonsense in, the same nonsense out: never a wrong time said with
    // confidence.
    expect(clockLabel("nope")).toBe("nope");
    expect(clockLabel("42:00")).toBe("42:00");
  });

  it("repeats the chosen time back on the button", () => {
    expect(briefButtonLabel("07:00")).toBe("Set my brief for 7:00 am");
  });

  it("greets by name when there is one, and is not a receipt", () => {
    expect(greetingLine("Sean")).toContain("Sean");
    expect(greetingLine("  Sean  ")).toContain("Sean");
    expect(greetingLine("")).not.toContain("undefined");
    // "Thank you. I have got that." was correct and read like a form
    // confirming a submission. This is the first thing a chief of staff ever
    // says to the person they work for.
    for (const line of [greetingLine("Sean"), greetingLine("")]) {
      expect.soft(line, line).not.toMatch(/thank you|got that|saved|recorded/i);
    }
  });
});

describe("first run copy: the 1.0.12 lines (UX-FIRSTRUN-SCALE-1012 §1)", () => {
  it("opens with the Chief and the Hello heading, and says what the email is for", () => {
    const hello = FIRST_RUN_COPY.hello.welcome;
    expect(hello.chief).toBe("Hi. I am your Chief of Staff. Tell me what to call you and I will get the rest ready.");
    expect(hello.heading).toBe("Hello");
    expect(hello.emailHelper).toBe("For your setup guide and news. Nothing else.");
  });

  it("reports what the look around found in one line, and only what it found", () => {
    const reading = (over: Partial<{ agents: { name: string; installed: boolean; localModel?: { model: string; place?: "here" | "elsewhere" } }[]; signedOutAgents: { name: string }[] }>) =>
      ({ agents: [], signedOutAgents: [], ...over });
    expect(probeLine(null)).toBeNull();
    expect(probeLine(reading({}))).toBeNull();
    expect(probeLine(reading({ agents: [{ name: "Claude Code", installed: true }] }))).toBe("Found Claude Code, signed in.");
    expect(probeLine(reading({ signedOutAgents: [{ name: "Codex" }] }))).toBeNull();
    expect(probeLine(reading({ agents: [{ name: "Local", installed: true, localModel: { model: "Qwen3 27B", place: "here" } }] })))
      .toBe("Found Qwen3 27B running on this computer.");
    expect(probeLine(reading({ agents: [{ name: "Fuigo", installed: false }] }))).toBe("Found the engine that came in the box.");
    expect(probeLine(reading({ agents: [{ name: "Claude Code", installed: true }, { name: "L", installed: true, localModel: { model: "q", place: "here" } }] })))
      .toBe("Found Claude Code and a local model. Details next.");
  });

  it("names the next weekday the brief runs, never a weekend", () => {
    // 2026-10-29 is a Thursday, 10-30 a Friday, 10-31 a Saturday.
    expect(briefSavedLine("08:00", new Date(2026, 9, 29, 12))).toBe("Morning brief saved. Next run tomorrow at 8:00 am.");
    expect(briefSavedLine("08:00", new Date(2026, 9, 30, 12))).toBe("Morning brief saved. Next run Monday at 8:00 am.");
    expect(briefSavedLine("08:00", new Date(2026, 9, 31, 12))).toBe("Morning brief saved. Next run Monday at 8:00 am.");
    expect(briefSavedLine("08:00", new Date(2026, 10, 1, 12))).toBe("Morning brief saved. Next run tomorrow at 8:00 am.");
    // Before the hour on a weekday the scheduler runs today (Friday 07:00).
    expect(briefSavedLine("08:00", new Date(2026, 9, 30, 7))).toBe("Morning brief saved. Next run today at 8:00 am.");
    expect(briefSavedLine("08:00", new Date(2026, 9, 30, 8))).toBe("Morning brief saved. Next run Monday at 8:00 am.");
    expect(briefSavedLine("08:00", new Date(2026, 10, 1, 7))).toBe("Morning brief saved. Next run tomorrow at 8:00 am.");
  });

  it("runs the first-run brief at 8, the hour every line about it says", () => {
    expect(FIRST_RUN_BRIEF_TIME).toBe("08:00");
    expect(FIRST_RUN_COPY.chat.jobs.rows[0].sub).toMatch(/every morning at 8\./);
    expect(FIRST_RUN_COPY.flow["do-it"].morning.yes).toBe("Yes, every weekday at 8");
  });

  it("offers four Flux rows, routing first, and names the apps by example", () => {
    const rows = FIRST_RUN_COPY.flux.key.features.map((row) => row.title);
    // MAIN RULING 2026-11-14 copy-consist: use count-free copy until the catalog loads.
    expect(rows).toEqual(["Smart routing", "Connected apps", "Pictures", "Talk instead of type"]);
    expect(FIRST_RUN_COPY.flux.key.features[1].body).toMatch(/Gmail, Slack, Notion, GitHub/);
    expect(FIRST_RUN_COPY.flux.key.submit).toBe("Connect Flux Router");
  });
});
