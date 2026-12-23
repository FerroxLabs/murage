// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H34 help article (MAIN-RULING :20331 on :20250): the bot email section says the bot's level decides first, in the
// ruled words, and the old Ask line ("nothing goes out until you tap Send", untrue since the owner's own chat send
// goes) is gone from the docs source and from what murage_help hands a bot.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HELP_INDEX } from "./help-index";
import { helpResultForBot, searchHelpForBot } from "./help-search";

const RULED =
  "You choose who a bot can email without asking. The choice is under Advanced. Your bot's level decides first. At Ask, every email waits for you. At Automatic, this choice applies. " +
  'With "Nobody. I approve every email", the bot writes each email and waits until you tap Send. An email you ask for yourself in chat still goes.';
const OLD = "nothing goes out until you tap Send";
const SOURCE = fileURLToPath(new URL("../apps/docs/content/docs/features/bot-tools.mdx", import.meta.url));

describe("H34 help article: bot email level words", () => {
  it("murage_help answers a question about bot email approval with the ruled paragraph, never the old Ask line", () => {
    const hit = searchHelpForBot("who can my bot email without asking, approve every email").find((r) => r.id === "features/bot-tools#bot-email");
    expect(hit, "murage_help finds the bot email section").toBeDefined();
    const text = helpResultForBot(hit!).text ?? "";
    expect({ ruled: text.includes(RULED), old: text.includes(OLD) }).toEqual({ ruled: true, old: false });
  });

  it("the docs source and the whole help index hold the ruled paragraph and no copy of the old sentence", () => {
    const source = readFileSync(SOURCE, "utf8");
    const index = HELP_INDEX.filter((entry) => entry.text.includes(OLD)).map((entry) => entry.id);
    expect({ sourceRuled: source.includes(RULED), sourceOld: source.includes(OLD), indexOld: index }).toEqual({ sourceRuled: true, sourceOld: false, indexOld: [] });
  });
});
