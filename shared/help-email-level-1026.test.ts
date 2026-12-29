// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H34 help article (MAIN-RULING :20331 on :20250): the bot email section says the bot's level decides first, in the
// ruled words, and the old Ask line ("nothing goes out until you tap Send", untrue since the owner's own chat send
// goes) is gone from the docs source and from what murage_help hands a bot.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { capabilityFacts } from "./capability-facts";
import { CAPABILITY_ENTRIES } from "./capability-db";
import { HELP_INDEX } from "./help-index";
import { helpResultForBot, searchHelpForBot } from "./help-search";

const RULED =
  "You choose who a bot can email without asking. The choice is under Advanced. Your bot's level decides first. At Ask, email waits for you, except a new one you ask for yourself. At Full access, this choice applies. " +
  'With "Nobody. I approve every email", the bot writes each email and waits until you tap Send. An email you ask for yourself in chat can still go.';
// MAIN-RULING r254 (1): "every email waits" was false for the owner's own ask (server/email/send-policy.ts ownerSend), so the ruled words say the exception.
const OLD = "nothing goes out until you tap Send";
const SOURCE = fileURLToPath(new URL("../apps/docs/content/docs/features/bot-tools.mdx", import.meta.url));

describe("H34 help article: bot email level words", () => {
  it("murage_help answers a question about bot email approval with the ruled paragraph, never the old Ask line", () => {
    const hit = searchHelpForBot("who can my bot email without asking, approve every email").find((r) => r.id === "features/bot-tools#bot-email");
    expect(hit, "murage_help finds the bot email section").toBeDefined();
    const text = helpResultForBot(hit!).text ?? "";
    expect({ ruled: text.includes(RULED), old: text.includes(OLD) }).toEqual({ ruled: true, old: false });
  });

  // MAIN-RULING r254 (1): send-policy.ts ownerSend goes to a new address with no card, so the bot's own answer says so.
  it("the bot's own answer says an email the owner asks for can go without approval", () => {
    const entry = CAPABILITY_ENTRIES.find((candidate) => candidate.id === "cap:apps.bot-email");
    expect(entry?.answer ?? "").toContain("In your own chat with a bot, it can send an email you ask for, even to a new address, without your approval, also when you choose nobody. For everything else, it waits for you at Ask first. Between Ask first and No limits, you choose who it can email without asking: nobody, or people who have emailed it, after you approve its first reply to each new person. At No limits it can send without asking first.");
    expect(entry?.text ?? "").not.toContain("Anything long, with attachments or with many addresses still waits for you, and");
  });

  it("the docs source and the whole help index hold the ruled paragraph and no copy of the old sentence", () => {
    const source = readFileSync(SOURCE, "utf8");
    const index = HELP_INDEX.filter((entry) => entry.text.includes(OLD)).map((entry) => entry.id);
    expect({ sourceRuled: source.includes(RULED), sourceOld: source.includes(OLD), indexOld: index }).toEqual({ sourceRuled: true, sourceOld: false, indexOld: [] });
  });
});

it("checks account availability and sends address setup to the bot’s Email page", () => {
  const question = "Give yourself an email address";
  const answers = searchHelpForBot(question);
  const guidance = "A bot can have its own email address once bot email is available on your Flux Router account. Open your bot's settings → Email to check availability and set up the address.";
  for (const id of ["features/bot-tools#bot-email", "cap:apps.bot-email"]) {
    const answer = helpResultForBot(answers.find(hit => hit.id === id)!);
    expect.soft(answer.text).toContain(guidance);
    expect.soft(answer.where).toBe("your bot's settings → Email");
  }
  expect(capabilityFacts(question)).toContain(guidance);
});
