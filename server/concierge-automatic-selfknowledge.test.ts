// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Q1024-CONCIERGE (GAPCHECK-1024-RELEASE row 21): the concierge answers a product question from murage_help (searchHelp) or, on a
// turn with no agents mount, from capabilityFacts. Run on real engines, both sources knew nothing of Automatic, so the engines said
// "the documentation does not cover it" or named the old four levels. Each row asks the question a customer asks, through the two
// production routes, and checks the 1.0.24 facts come back.
import { describe, expect, it } from "vitest";
import { capabilityFacts } from "../shared/capability-facts.ts";
import { HELP_INDEX } from "../shared/help-index.ts";
import { searchHelp } from "../shared/help-search.ts";
import { NO_TOOL_SURFACE, renderMurageTurn } from "./murage-tool-surface.ts";
import { CAPABILITY_ENTRIES } from "../shared/capability-db.ts";

const APPROVAL_FACTS = [
  "At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some.",
  "To be asked more often, click the arrow next to the level under the message box and choose Ask first.",
  "Click Auto or No limits for the menu.",
  "Below No limits it asks before other payments, messaging someone new or public posts.",
  "An email you ask for can go to someone new without a card.",
];
const QUESTIONS = [
  "Is Full access the default for new bots?",
  "What does Automatic mean in Murage and is it the default for my new bots?",
  "How do I make my bot ask me before every action?",
  "Switch a bot to Ask first",
  "What does Murage always ask me about even in Automatic?",
  "I upgraded from an older version. Will my bots suddenly stop asking permission?",
  "What permission levels can I pick, and what are they called?",
];

describe("1.0.24 Automatic mode self-knowledge", () => {
  const rule = "At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe";
  it("quotes the No limits rule for routines in engine facts", () => {
    const block = renderMurageTurn({ text: QUESTIONS[0] } as never, NO_TOOL_SURFACE, {}).text;
    expect(block).toContain(rule + ".");
    expect(block).toContain("deleting your home folder, a system folder or a whole disk");
    expect(block).not.toContain("or public sends are refused");
  });
  it("quotes the No limits rule for webhooks in murage_help", () => {
    const hit = searchHelp("Routines, webhooks and hand-offs at No limits", { limit: 5 })
      .find(row => row.id.endsWith("#routines-webhooks-and-hand-offs-at-no-limits"));
    expect(hit?.text).toBe(rule + ", such as erasing a disk or your home folder.");
  });
  it.each([
    ["What still stops at No limits", "Murage normally asks before a wipe it recognizes, such as deleting your home folder, but it can miss some."],
    ["Full access and the stop line", "Murage can miss some deletions."],
    ["Built-in protections", "bots may ask you before they delete things"],
    ["Ubuntu", "At No limits, Murage normally asks only before a wipe it recognizes, but it can miss some."],
  ])("murage_help qualifies deletion advice for %s", (question, advice) => {
    const results = searchHelp(question, { limit: 5 });
    expect(results.find(hit => hit.heading === question)?.text).toContain(advice);
  });
  it.each(QUESTIONS)("murage_help ranks the Automatic record first: %s", (question) => {
    const hit = searchHelp(question, { limit: 5 })[0];
    expect(hit?.id).toBe("cap:bots.automatic-mode");
    for (const fact of APPROVAL_FACTS) expect.soft(hit?.text).toContain(fact);
  });

  it.each(QUESTIONS)("the no-agents facts block names Full access, Ask first and when Murage asks: %s", (question) => {
    // the production route for a turn with no agents mount (murage-tool-surface.ts renderMurageTurn)
    const block = renderMurageTurn({ text: question } as never, NO_TOOL_SURFACE, {}).text;
    expect(block).toContain(capabilityFacts(question));
    expect(block).toContain("New bots use Full access.");
    expect(block).toContain("Ask first");
    for (const fact of APPROVAL_FACTS) expect.soft(block).toContain(fact);
    expect(block).toContain("keeps every bot's level");
  });

  it("no capability record still teaches the pre-1.0.24 four level names", () => {
    for (const entry of CAPABILITY_ENTRIES) expect(`${entry.text} ${entry.answer}`, entry.capability).not.toMatch(/Ask, Auto, Full access/);
  });

  it("the approvals help page no longer teaches the pre-1.0.24 level names", () => {
    const levels = HELP_INDEX.filter((entry) => entry.id.startsWith("features/approvals-and-inspector#approval-levels"));
    expect(levels.length).toBeGreaterThan(0);
    for (const entry of levels) {
      expect(entry.id).toContain("full-access-ask-first");
      expect(entry.heading).toBe("Approval levels: Full access, Ask first, Auto and No limits");
      expect(entry.text).toContain("choose Ask first");
      expect(entry.text).not.toContain("**Ask** (Ask for approval)");
    }
    const full = HELP_INDEX.find(entry => entry.id === "features/approvals-and-inspector#full-access-and-the-stop-line");
    expect(full?.text).toContain("Under Full access a bot runs commands");
  });
  it("no current help page outside the changelog teaches Automatic as a level", () => {
    const stale = HELP_INDEX.filter((entry) => !entry.id.startsWith("changelog") && /Ask, Auto,? (and |or )?Full access|\bAutomatic\b(?! (?:updates|downloads)\b)/.test(entry.text)).map((entry) => entry.id);
    expect(stale).toEqual([]);
  });

  it("the Muse Code limits record names the 1.0.24 levels", () => {
    const entry = CAPABILITY_ENTRIES.find((candidate) => candidate.id === "cap:engines.muse-code");
    expect(entry?.text ?? "").toContain("writes files only at Full access or No limits");
    expect(entry?.text ?? "").not.toContain("(Full access)");
  });

  // Round 5: one row per retired page, read from the shipped help index the concierge searches (a revert of any single page goes RED here).
  const RETIRED_PAGES = [
    { id: "features#automation", now: "Ask first, Full access, Auto and No limits" },
    { id: "features/automation#routine-approval-level", now: "Ask first, Full access, Auto or No limits" },
    { id: "providers#muse-code", now: "it writes files only at Full access or No limits" },
    { id: "computers/local-computer#ubuntu", now: "At Ask first, every click, key press and other change asks you first, but looking at your screen doesn't; Full access, Auto and No limits act without asking" },
  ];
  it.each(RETIRED_PAGES)("help page $id names the 1.0.24 levels and not Automatic", ({ id, now }) => {
    const entry = HELP_INDEX.find((candidate) => candidate.id === id);
    expect(entry, id).toBeDefined();
    expect(entry?.text ?? "").toContain(now);
    expect(entry?.text ?? "").not.toContain("Automatic");
  });
});

// Q1024-CONCIERGE round 3: the five other stale answers. One row per question, each driven through both production routes.
const STALE = [
  { id: "cap:engines.bundled-fuigo", question: "Which Fuigo version does Murage bundle?", facts: ["1.0.57 is the current one", "Desktop Murage bundles"] },
  { id: "cap:memory.unreachable", question: "What happens if a bot cannot reach its memory?", facts: ["still catching up", "Nothing is lost"] },
  { id: "cap:settings.whats-new", question: "Where do I find what's new in this version?", facts: ["menu under your name", "Read the full release notes"] },
  { id: "cap:engines.connect-provider", question: "How do I connect a model provider?", facts: ["Murage starts the AI apps installed", "Continue with ChatGPT"] },
  { id: "cap:settings.phone-app", question: "How do I set up Murage on my phone?", facts: ["Phone and other devices", "Tailscale"] },
  { id: "cap:settings.needs-you", question: "What is the Needs you list in the sidebar?", facts: ["waiting for your answer", "See all in Inbox"] },
];

describe("1.0.24 stale answers: memory unreachable, What's new, model provider, phone, Needs you", () => {
  it.each(STALE)("murage_help ranks $id first: $question", ({ id, question }) => {
    expect(searchHelp(question, { limit: 5 })[0]?.id).toBe(id);
  });

  it.each(STALE)("the no-agents facts block carries the answer for $id", ({ question, facts }) => {
    const block = renderMurageTurn({ text: question } as never, NO_TOOL_SURFACE, {}).text;
    expect(block).toContain(capabilityFacts(question));
    for (const fact of facts) expect(block).toContain(fact);
  });
});
