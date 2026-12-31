import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";

import { ApprovalCard } from "./ApprovalCard";
import type { CardClass } from "../../shared/fold-scopes";
import { PendingApprovalPanel, alwaysAllowLabel, approvalGrants, pendingOf, spokenApprovalPrompt, spokenToolAction, type Pending } from "./PendingApproval";
import type { Message } from "@/state/store";
import { approvalTitle, approvalReason, isPendingApprovalMessage } from "@/lib/pending-approval";
import { skillRequestBehavior } from "../../shared/skill-request";
import { setLocale, t } from "@/lib/i18n";
import { loadPlainApproval } from "@/lib/plain-approval";

// The plain words load after the first paint (src/lib/plain-approval.ts);
// these cards are checked as they read once they have.
beforeAll(() => loadPlainApproval());

/** APPROVAL-ONE-CARD: a waiting card is read and answered in the composer
 * panel (the chat keeps one line), so its words are checked there. */
const waiting = (message: Message, who?: string) =>
  renderToStaticMarkup(createElement(PendingApprovalPanel, { pending: pendingOf(message), who, threadId: message.card?.routineRequest?.threadId ?? "t1" }));

it("reviews the Library facts and keeps the Add outcome on the card", () => {
  const message: Message = {
    id: "library-message", at: 1, role: "bot", kind: "options",
    card: {
      requestId: "p.library-message", tool: "propose_library_add", options: ["Add", "Not now"],
      title: 'Scout suggests adding "Planner" from the Library',
      subtitle: "Adds 1 new bots: Weekly Planner",
      detail: "Earlier, this chat read outside content.",
      libraryAdd: { facts: { name: "Planner", bots: [{ name: "Weekly Planner" }], skills: [], playbooks: [], rooms: [], routines: [], apps: [] } },
    },
  };
  expect(waiting(message)).toContain("Weekly Planner");
  expect(waiting(message)).toContain("Earlier, this chat read outside content.");
  const settled = { ...message, card: { ...message.card!, answered: "allow", held: "Added: 1 new bots in Planner" } };
  expect(renderToStaticMarkup(createElement(ApprovalCard, { message: settled }))).toContain("Added: 1 new bots in Planner");
});

const routineRequest = {
  version: 1 as const,
  requestId: "routine-request",
  botId: "bot-1",
  threadId: "thread-1",
  createdAt: 1,
};

describe("ApprovalCard: an Allow a restart left unconfirmed", () => {
  it.each(["Bash", "local_computer_consent"])("%s: says it was allowed and may have run, never Denied", (tool) => {
    // stored by recover() in server/decision/implementation.ts; 1.0.26 reads the same words
    const message: Message = { id: "cut", role: "bot", kind: "options", at: 1,
      card: { title: "Approval", subtitle: "make deploy", options: ["Allow", "Deny"], tool, answered: "Allowed, not run (restart)" } };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).not.toMatch(/Denied|Not allowed/);
    expect(markup).toContain("You allowed this, but Murage restarted before it was confirmed. Check whether it ran.");
  });
});

describe("ApprovalCard hold explanation", () => {
  it.each([undefined, "allow", "deny"] as const)("only presents a current hold for unanswered cards (%s)", answered => {
    const held = "This task started outside the desktop. Your approval is required before this action can continue.";
    const message: Message = { id: "held-card", role: "bot", kind: "options", at: 1,
      card: { title: "Approval", subtitle: "Synthetic web search", options: ["Allow", "Deny"], tool: "WebSearch", held, answered } };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    if (answered) {
      expect(markup).not.toContain(held);
      // UX-TRUST-MOMENTS-1012 1.1: the outcome line says what the server knows
      expect(markup).toContain(answered === "allow" ? "Approved" : "Denied");
    } else expect(markup).toContain(held);
    expect(message.card!.held).toBe(held);
    expect(message.card!.answered).toBe(answered);
  });
});

it("renders persisted routine delivery failures without a success outcome", () => {
  const held = "That webhook changed after this confirmation card was prepared.";
  const message: Message = { id: "failed-routine", role: "bot", kind: "options", at: 1,
    card: { title: "Update webhook", subtitle: "Reviewed instructions", options: ["Confirm", "Cancel"],
      tool: "manage_webhook", requestId: "routine-request", answered: "allow", held,
      routineRequest: { ...routineRequest, kind: "webhook", operation: { action: "pause", webhookId: "hook", expectedUpdatedAt: 1 } } } };
  const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
  expect(markup).toContain(held);
  expect(markup).toContain('data-card-outcome="failed"');
  expect(markup).not.toContain('Webhook paused');
  expect(markup).not.toContain('data-card-outcome="allow"');
});

describe("ApprovalCard settled state", () => {
  it.each(["memory_save", "other_tool"])("an ended %s question has no answer controls", tool => {
    const message: Message = { id: "ended", role: "bot", kind: "options", at: 1,
      card: { title: tool, subtitle: "", options: ["Allow once", "Deny"], tool, requestId: "ended", answered: "Cancelled", dismissed: true, orphaned: true } };
    expect(isPendingApprovalMessage(message)).toBe(false);
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("stopped waiting for this. Ask it again.");
    expect(markup).not.toContain("Allow once");
    expect(markup).not.toContain("Deny");
  });

  it.each([
    ["allowed", "Approved"], ["denied", "Denied"], ["expired", "Expired"], ["answered", "Answered"],
    ["closed", "stopped waiting"], ["unconfirmed", "not been confirmed"], [undefined, "Answered"],
  ] as const)("a masked record shows its outcome (%s)", (settledOutcome, words) => {
    const message: Message = { id: "card", role: "bot", kind: "options", at: 1,
      card: { title: "Approval", subtitle: "«redacted»", options: [], tool: "Bash", answered: "«redacted»", settledOutcome } };
    const html = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(html).toContain(words);
    if (settledOutcome !== "denied") expect(html).not.toContain("Denied");
  });

  it("shows an image approval nobody answered as not answered, never as a denial", () => {
    const message: Message = { id: "image-card", role: "bot", kind: "options", at: 1,
      card: { title: "Approve image generation", subtitle: "One image · flux · flux-image-1 · high · 1024x1024", options: ["Allow", "Deny"],
        tool: "generate_image", requestId: "image-1", answered: "unavailable", dismissed: true } };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    // 1.1, H08: who stopped waiting, never a denial
    expect(markup).toContain("stopped waiting for this. Ask it again.");
    expect(markup).not.toContain("Denied");
    expect(markup).toContain("generate image");
  });
});

const createRoutineOperation = {
  action: "create" as const,
  routine: {
    name: "Backlog review",
    instructions: "Review every item in the backlog.",
    schedule: { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    runOn: "ember" as const,
    durationMinutes: 30,
  },
};

describe("ApprovalCard routine proposals", () => {
  it("describes a chat-created routine as scheduling rather than a raw tool call", () => {
    const message: Message = {
      id: "routine-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Confirm routine",
        subtitle: "Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: createRoutineOperation },
      },
    };

    const markup = waiting(message);
    expect(markup).toContain("Confirm this routine");
    expect(markup).toContain("Weekdays at 09:00");
    expect(markup).not.toContain("schedule_routine");
  });

  it("records the exact routine action after confirmation", () => {
    const message: Message = {
      id: "routine-delete-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Delete “Daily inbox”?",
        subtitle: "Delete “Daily inbox”?\nWhen: Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "delete", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Delete “Daily inbox”?");
    expect(markup).toContain("Routine deleted");
  });

  it("does not imply a run-now request has already started", () => {
    const message: Message = {
      id: "routine-run-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Run now “Daily inbox”?",
        subtitle: "Action: Run routine now\nName: Daily inbox",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "run_now", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Routine run queued");
    expect(markup).not.toContain("Routine started");
  });

  it("speaks a routine's concise title instead of narrating all instructions", () => {
    const instructions = "Review every item in the backlog. ".repeat(500);
    const message: Message = {
      id: "routine-voice-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Schedule routine “Backlog review”?",
        subtitle: `Action: Create routine\n\nInstructions:\n${instructions}`,
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: createRoutineOperation },
      },
    };
    const pending: Pending = {
      message,
      requestId: "routine-request",
      tool: "schedule_routine",
      detail: message.card!.subtitle,
    };

    const spoken = spokenApprovalPrompt(pending, "Mochi");
    expect(spoken).toContain("Schedule routine “Backlog review”?");
    expect(spoken).toContain("Review the schedule and instructions on screen");
    expect(spoken).not.toContain("Review every item in the backlog");
    expect(spoken.length).toBeLessThan(200);
  });
});

describe("ApprovalCard learned skills", () => {
  it("maps create and update choices to approval while keeping refusals denied", () => {
    expect(skillRequestBehavior("Enable")).toBe("allow");
    expect(skillRequestBehavior("Update")).toBe("allow");
    expect(skillRequestBehavior("Apply")).toBe("allow");
    expect(skillRequestBehavior("Deny")).toBe("deny");
    expect(skillRequestBehavior("Dismiss")).toBe("deny");
    expect(skillRequestBehavior("unexpected")).toBe("deny");
  });

  it("describes a staged skill as enablement rather than a raw tool call", () => {
    const message: Message = {
      id: "skill-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: 'Enable skill "file-expense"?',
        subtitle: "Files an expense in the company portal.",
        options: ["Enable", "Deny"],
        requestId: "skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-1",
          action: "create",
          name: "file-expense",
          gist: "Files an expense in the company portal.",
          source: "learn:conversation",
          preview: "---\nname: file-expense\ndescription: Files an expense.\n---\n\n# File expense\n",
          sha256: "abcdef0123456789".repeat(4),
          warnings: [],
          createdAt: 1,
        },
      },
    };

    const markup = waiting(message);
    expect(markup).toContain("Enable this learned skill");
    expect(markup).toContain("Files an expense in the company portal.");
    expect(markup).toContain("Review the complete SKILL.md before enabling");
    expect(markup).toContain("Source: learn:conversation");
    expect(markup).toContain("name: file-expense");
    expect(markup).toContain("sha256 abcdef01");

    const spoken = spokenApprovalPrompt(
      { message, requestId: "skill-request", tool: "stage_skill", detail: message.card!.subtitle },
      "Mochi",
    );
    expect(spoken).toContain('Enable skill "file-expense"?');
    expect(spoken).toContain("Should I enable it?");
  });

  it("labels a reviewed skill replacement as an update", () => {
    const message: Message = {
      id: "skill-update",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: 'Update skill "verify-app"?',
        subtitle: "Refreshes the verified workflows.",
        options: ["Update", "Deny"],
        requestId: "skill-update-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-update-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-update",
          action: "update",
          name: "verify-app",
          gist: "Refreshes the verified workflows.",
          source: "learn:maintenance",
          preview: "---\nname: verify-app\ndescription: Verifies the app.\n---\n",
          sha256: "abcdef0123456789".repeat(4),
          warnings: [],
          createdAt: 1,
        },
      },
    };

    expect(waiting(message)).toContain("Update this learned skill");
    expect(waiting(message)).toContain("replacing the current version");
    const spoken = spokenApprovalPrompt(
      { message, requestId: "skill-update-request", tool: "stage_skill", detail: message.card!.subtitle },
      "Mochi",
    );
    expect(spoken).toContain("Should I update it?");

    message.card!.answered = "allow";
    expect(renderToStaticMarkup(createElement(ApprovalCard, { message }))).toContain("Skill updated");
  });

  it("keeps an old persisted skill card readable but deny-only", () => {
    const message: Message = {
      id: "legacy-skill-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Enable old skill?",
        subtitle: "This card predates reviewed hashes.",
        options: ["Enable", "Dismiss"],
        requestId: "legacy-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "legacy-request",
          botId: "bot-1",
          threadId: "thread-1",
          stagedId: "staged-1",
          action: "create",
          name: "old-skill",
          gist: "Old skill",
          warnings: [],
          createdAt: 1,
        },
      },
    };

    const markup = waiting(message);
    expect(markup).toContain("created by an older build");
    expect(markup).toContain("cannot be applied");
    expect(markup).toContain("create the skill again");

    message.card!.skillRequest!.action = "update";
    expect(waiting(message))
      .toContain("propose the update again");
  });
});

describe("the one-time 'use this computer' card", () => {
  const consent = (answered?: string): Message => ({ id: "consent-card", role: "bot", kind: "options", at: 1,
    card: { title: "Let @Screen use this computer?",
      subtitle: "@Screen is set to Auto, which on this Mac means your own screen, mouse and keyboard. Allow and Murage remembers it for this bot.",
      options: ["Allow", "Deny"], requestId: "consent-1", tool: "local_computer_consent", approvalScope: "local-computer",
      held: "Asked once for each bot on Auto.", answered } });
  const bot = { name: "Screen" } as Parameters<typeof ApprovalCard>[0]["bot"];

  it("reads as a sentence with a plain explanation, not a tool name and a code box", () => {
    const markup = waiting(consent(), "Screen");
    expect(markup).toContain("Let @Screen use this computer?");
    expect(markup).not.toContain("local computer consent");
    expect(markup).not.toContain("local_computer_consent");
    expect(markup).not.toContain("<pre");
    expect(markup).toContain("your own screen, mouse and keyboard");
  });

  it("settles as Approved or Not allowed", () => {
    expect(renderToStaticMarkup(createElement(ApprovalCard, { bot, message: consent("allow") }))).toContain("Approved");
    const denied = renderToStaticMarkup(createElement(ApprovalCard, { bot, message: consent("deny") }));
    expect(denied).toContain("Not allowed");
    expect(denied).not.toContain("Denied");
  });
});

// An ACP engine (Fuigo, the engine the included Chief of Staff runs on) does
// not send a tool NAME in `session/request_permission` — it sends the
// permission KIND ("other", "edit", "execute"…), and the driver forwards that
// kind as the card's tool (server/drivers/acp/core.ts). The card used to read
// the kind out loud as the verb: "Business Planner wants to other".
describe("ApprovalCard ACP permission kinds", () => {
  const card = (tool: string, subtitle = "agents__list_bots"): Message => ({
    id: `acp-${tool}`, role: "bot", kind: "options", at: 1,
    card: { title: "Approval", subtitle, options: ["Allow", "Deny"], tool, requestId: `acp-${tool}` },
  });
  const bot = { name: "Business Planner" } as Parameters<typeof ApprovalCard>[0]["bot"];
  const render = (tool: string) => waiting(card(tool), bot!.name);

  it.each([
    ["other", "Business Planner wants to use a tool"],
    ["edit", "Business Planner wants to edit a file"],
    ["read", "Business Planner wants to read a file"],
    ["delete", "Business Planner wants to delete a file"],
    ["move", "Business Planner wants to move a file"],
    ["search", "Business Planner wants to search"],
    ["fetch", "Business Planner wants to fetch a web page"],
    ["execute", "Business Planner wants to run a command"],
    ["shell", "Business Planner wants to run a command"],
    ["think", "Business Planner wants to think it through"],
    ["switch_mode", "Business Planner wants to change its mode"],
  ])("says what %s means in English", (kind, sentence) => {
    expect(render(kind)).toContain(sentence);
  });

  it("never reads a bare permission kind out loud as the verb", () => {
    for (const kind of ["other", "edit", "execute", "switch_mode"]) {
      expect(render(kind)).not.toContain(`wants to ${kind}</h2>`);
      // …and the kind is not a tool name, so it does not go in the badge either
      expect(render(kind)).not.toContain(`text-ink-secondary">${kind}<`);
    }
  });

  it("still shows what was asked, and says a real command in words", () => {
    expect(render("other")).toContain("agents__list_bots");
    const real = waiting(card("Bash", "git status"), bot!.name);
    expect(real).toContain("Business Planner wants to use git");
    // the command itself is still on the panel, behind Show command
    expect(real).toContain("Show command");
    expect(real).toContain("git status");
  });
});

describe("tool approvals, spoken on a call", () => {
  it.each([
    ["other", "Agents_web_search", "search the web"],
    ["search_tool", "", "search the web"],
    ["WebSearch", "latest AI news", "search the web"],
    ["fetch", "https://www.reuters.com/technology/ai", "open a page on reuters.com"],
    ["web_fetch", "", "open a web page"],
    ["Bash", "ls -la ~/Documents", "list files"],
    ["Bash", "find . -name old -delete", "run a command on your computer"],
    ["Bash", "curl --json @a.json https://example.com", "run a command on your computer"],
    ["Edit", "src/components/CallView.tsx", "change CallView.tsx"],
    ["Read", "notes/board.md", "read board.md"],
    ["mcp__gmail__send_email", "", "use send email"],
    ["other", "{\"weird\": true}", "use a tool"],
    ["Local computer approval", "composio__COMPOSIO_MULTI_EXECUTE_TOOL", "use your connected apps"],
    ["Local computer approval", "composio__COMPOSIO_SEARCH_TOOLS", "look up which app tools to use"],
    ["Local computer approval", 'python3 -c "\nimport json\np=1"', "run a small script on your computer"],
    ["other", "agents__send_voice_note", "send you a voice note"],
  ])("%s / %s → %s", (tool, detail, action) => {
    expect(spokenToolAction(tool, detail)).toBe(action);
  });

  it("asks in the bot's own voice on a one-to-one call, and names the bot in a group", () => {
    const message = { id: "a1", role: "bot", kind: "options", at: 1, card: { tool: "other", subtitle: "Agents_web_search", requestId: "r1" } } as unknown as Message;
    const pending: Pending = { message, requestId: "r1", tool: "other", detail: "Agents_web_search" };
    expect(spokenApprovalPrompt(pending, "Ember", true)).toBe("Can I search the web? Yes or no.");
    expect(spokenApprovalPrompt(pending, "Ember")).toBe("Ember would like to search the web. Yes or no?");
  });
});

describe("ApprovalCard names a recognised action behind an ACP kind", () => {
  // 1.0.28: the one box at the composer says it; the chat keeps no row while the card waits
  const render = (subtitle: string) => waiting({
    id: "a", role: "bot", kind: "options", at: 1, card: { title: "Local computer approval", subtitle, options: ["Allow", "Deny"], tool: "other", requestId: "r" },
  } as Message, "Ember");
  it.each([
    ["agents__send_voice_note", "Ember wants to send you a voice note"],
    ["composio__COMPOSIO_MULTI_EXECUTE_TOOL", "Ember wants to use your connected apps"],
    ["agents__list_bots", "Ember wants to use a tool"],
  ])("%s → %s", (subtitle, sentence) => {
    expect(render(subtitle)).toContain(sentence);
  });
});

describe("the stop line's grants on a pending approval", () => {
  const pending = (card: Partial<NonNullable<Message["card"]>>): Pending => ({
    message: { id: "m", role: "bot", kind: "options", at: 1, card: { title: "Approval needed", subtitle: "rm -rf ~/Documents/old", options: ["Allow", "Deny"], tool: "Bash", requestId: "r", ...card } },
    requestId: "r",
    tool: "Bash",
    allowKey: card.allowKey,
    exactAllowKey: card.exactAllowKey,
    detail: "rm -rf ~/Documents/old",
  });

  it("offers the 12-hour task row when the card's class offers it, on any surface", () => {
    const cardClass: CardClass = { reason: "stop-line", stop: { kind: "delete", public: false, placed: true, places: 1 }, unattended: false, automated: false, keys: ["allowKey", "taskAllowKey"] };
    const stop = pending({ allowKey: "stop:delete:/Users/ada/Documents/old", taskAllowKey: "stop:delete:/Users/ada/Documents/old", cardClass });
    expect(approvalGrants(stop, { desktop: true, hasBot: true })).toEqual({ always: true, exact: false, forTask: true, forRoutine: false });
    expect(approvalGrants(stop, { desktop: false, hasBot: true })).toEqual({ always: false, exact: false, forTask: true, forRoutine: false });
    // UX-TRUST-MOMENTS-1012 F18: a card from an older build (no class) never offers a task row
    const legacy = pending({ allowKey: "stop:delete:/Users/ada/Documents/old", taskAllowKey: "stop:delete:/Users/ada/Documents/old" });
    expect(approvalGrants(legacy, { desktop: true, hasBot: true })).toEqual({ always: true, exact: false, forTask: false, forRoutine: false });
  });

  it("keeps Always allow but offers no task grant on an ordinary card", () => {
    expect(approvalGrants(pending({ allowKey: "Bash:git" }), { desktop: true, hasBot: true })).toEqual({ always: true, exact: false, forTask: false, forRoutine: false });
  });

  it("offers neither when the stop line could not say where", () => {
    expect(approvalGrants(pending({}), { desktop: true, hasBot: true })).toEqual({ always: false, exact: false, forTask: false, forRoutine: false });
  });
});

describe("the exact command grant on a pending approval", () => {
  const exactAllowKey = 'exact:["claude","/Users/ada/project","npm test | tee log"]';
  const pending = (card: Partial<NonNullable<Message["card"]>>): Pending => ({
    message: { id: "m", role: "bot", kind: "options", at: 1, card: { title: "Approval needed", subtitle: "npm test | tee log", options: ["Allow", "Deny"], tool: "Bash", requestId: "r", ...card } },
    requestId: "r",
    tool: "Bash",
    allowKey: card.allowKey,
    exactAllowKey: card.exactAllowKey,
    detail: "npm test | tee log",
  });

  it("offers the exact grant on the desktop, beside a per-program grant or alone", () => {
    expect(approvalGrants(pending({ exactAllowKey }), { desktop: true, hasBot: true })).toEqual({ always: false, exact: true, forTask: false, forRoutine: false });
    expect(approvalGrants(pending({ exactAllowKey, allowKey: "Bash:npm" }), { desktop: true, hasBot: true })).toEqual({ always: true, exact: true, forTask: false, forRoutine: false });
  });

  it("never offers it off the desktop or without a bot", () => {
    expect(approvalGrants(pending({ exactAllowKey }), { desktop: false, hasBot: true }).exact).toBe(false);
    expect(approvalGrants(pending({ exactAllowKey }), { desktop: undefined, hasBot: true }).exact).toBe(false);
    expect(approvalGrants(pending({ exactAllowKey }), { desktop: true, hasBot: false }).exact).toBe(false);
  });

  it("offers Always allow for this routine only on a routine run's card, and only on the desktop", () => {
    const routineCard = pending({ exactAllowKey: "exact:[\"claude\",\"/w\",\"ls\"]", routineAllowKey: "exact:[\"claude\",\"/w\",\"ls\"]", routineId: "r1" });
    expect(approvalGrants(routineCard, { desktop: true, hasBot: true }).forRoutine).toBe(true);
    expect(approvalGrants(routineCard, { desktop: false, hasBot: true }).forRoutine).toBe(false);
    expect(approvalGrants(pending({ routineAllowKey: "stop:delete:/x" }), { desktop: true, hasBot: true }).forRoutine).toBe(false);
  });

  it("names what the per-program grant covers", () => {
    expect(alwaysAllowLabel(pending({ allowKey: "Bash:git" }))).toBe("Always allow any git command");
    expect(alwaysAllowLabel(pending({ allowKey: "stop:delete:/Users/ada/old" }))).toBe("Always allow");
    expect(alwaysAllowLabel({ ...pending({ allowKey: "mcp__box__read" }), tool: "mcp__box__read" })).toBe("Always allow");
    // a connected-app grant covers the one action the card shows, and says so
    expect(alwaysAllowLabel({ ...pending({ allowKey: "app-action:GMAIL_SEND_EMAIL" }), tool: "other" })).toBe("Always allow Gmail: send email");
  });
});

describe("Murage for Chrome action cards (Fable H4, M9)", () => {
  const card = (subtitle: string): Message => ({ id: "ext", role: "bot", kind: "options", at: 1, card: { title: "Mira needs your approval", subtitle, options: ["Allow", "Deny"], tool: "browser_extension_action", requestId: "browser-1" } });
  // D3: the heading is the card's own sentence, never the tool's internal name.
  it("reads the heading the server wrote, not 'wants to browser extension action'", () => {
    const message: Message = { id: "ext-title", role: "bot", kind: "options", at: 1, card: { title: "Ember wants to click on example.com", subtitle: "click on https://example.com", options: ["Allow", "Deny"], tool: "browser_extension_action", requestId: "browser-2" } };
    const html = waiting(message);
    expect(html).toContain("Ember wants to click on example.com");
    expect(html).not.toContain("browser extension action");
    expect(html).not.toContain("browser_extension_action");
  });
  it("shows a long reviewed text collapsed, with a real toggle", () => {
    const body = "word ".repeat(500); const html = waiting(card(`fill on https://example.test\nArguments: {"text":"${body}"}`));
    expect(html).toContain('data-approval-held="collapsed"'); expect(html).toContain("aria-expanded");
  });
  it("a short one reads as before, without a toggle", () => {
    const html = waiting(card("click on https://example.test"));
    expect(html).not.toContain("aria-expanded"); expect(html).toContain("click on https://example.test");
  });
});

describe("ApprovalCard plain-language detail", () => {
  // the waiting card's detail, as the composer panel shows it
  const render = (tool: string, subtitle: string) => waiting({ id: "p", role: "bot", kind: "options", at: 1,
    card: { title: "Approval", subtitle, options: ["Allow", "Deny"], tool, requestId: "p" } } as Message);
  it("shows a file path as words, with the original text behind Show details", () => {
    const markup = render("Write", '{"file_path":"Newsletter/Spring offers.md"}');
    expect(markup).toContain("Newsletter/Spring offers.md");
    expect(markup).toContain("Show details");
    expect(markup).toContain("&quot;file_path&quot;:&quot;Newsletter/Spring offers.md&quot;");
  });
  it("says a shell command in words, with the bot's note, and keeps the command behind Show command", () => {
    const markup = render("mcp__x__run", '{"cmd":"rm -rf build","description":"Say hi"}');
    expect(markup).toContain("Cmd: rm -rf build");
    const sh = render("Bash", '{"command":"rm -rf build","description":"Say hi"}');
    expect(sh).toContain("Wants to delete build");
    expect(sh).toContain("What it is for: Say hi");
    expect(sh.indexOf("What it is for: Say hi")).toBeLessThan(sh.indexOf("Show command"));
    expect(sh.indexOf("Show command")).toBeLessThan(sh.indexOf("rm -rf build"));
  });
  it("shortens a long value in words and keeps the whole of it behind Show details", () => {
    const markup = render("mcp__x__mystery", '{"a":"1","b":"' + "y".repeat(200) + '"}');
    expect(markup).toContain("B: " + "y".repeat(119) + "…");
    expect(markup).toContain("y".repeat(200));
  });
  it.each(["ask_bot", "delegate", "browser_extension_action"])("renders Murage's own %s card text verbatim", tool => {
    const subtitle = '{"path":"notes.md"}';
    const markup = render(tool, subtitle);
    // as written: one monospace block, no lines made up from it
    expect(markup).toContain("<pre");
    expect(markup).toContain("{&quot;path&quot;:&quot;notes.md&quot;}");
    expect(markup).not.toContain("data-approval-plain");
    expect(markup).not.toContain("Path: notes.md");
  });
  it.each([
    ["edit", "change notes.md"],
    ["shell", "run a command on your computer"],
    ["other", "use a tool"],
  ])("says an engine's %s request in words, with the request itself folded", (tool, action) => {
    const markup = render(tool, '{"path":"notes.md"}');
    expect(markup).toContain(`Wants to ${action}`);
    expect(markup).toMatch(tool === "shell" ? />Show command</ : />Show details</);
  });
});

// A browser card's answer that resolves is accepted: the buttons stay held (via the controller's succeed())
// until `card.answered` removes them, the way the other cards do. Never `.finally(settle)`.
describe("browser card answer holds its buttons after the promise resolves", () => {
  it("wires a resolved answer to succeed and a rejected one to settle", () => {
    const source = readFileSync(join(__dirname, "ApprovalCard.tsx"), "utf8");
    expect(source).toContain("({ settle, succeed }) =>");
    expect(source).toContain(".then(succeed, settle)");
    expect(source).not.toContain(".finally(settle)");
  });
});


describe("marked routine confirmation", () => {
  it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("attributes a folder warning to the folder in %s", async locale => {
    await setLocale(locale);
    try {
      for (const file of ["summary.txt", null]) {
        const message: Message = { id: "folder", role: "bot", kind: "options", at: 1, card: {
          title: "Run weekly report?", subtitle: "Weekly report", tool: "manage_routine", options: ["Confirm", "Cancel"],
          requestId: routineRequest.requestId, routineRequest: { ...routineRequest, outsideRead: true, outsideSource: "downloaded file", outsideFolderFile: file, operation: { action: "run_now", routineId: "weekly", expectedUpdatedAt: 1 } },
        } };
        const markup = waiting(message);
        expect(markup).not.toContain(renderToStaticMarkup(t("noLimits.v1.callOutside").split("{source}")[0]));
        expect(markup).toContain(renderToStaticMarkup(file ? t("approval.folderFile", { name: file }) : t("approval.folderMarked")));
        expect(markup.includes("summary.txt")).toBe(Boolean(file));
      }
    } finally { await setLocale("en"); }
  });

  it("names the server target and shows the outside note before opening details, with no standing-grant choice", () => {
    const message: Message = { id: "outside-routine", role: "bot", kind: "options", at: 1, card: {
      title: 'Delete “Morning pictures”?', subtitle: 'Earlier, this chat read outside content (web page).\nAction: Delete routine\nName: Morning pictures',
      options: ["Confirm", "Cancel"], tool: "manage_routine", requestId: routineRequest.requestId,
      routineRequest: { ...routineRequest, outsideRead: true, outsideSource: "web page", operation: { action: "delete", routineId: "morning", expectedUpdatedAt: 1 } },
    } };
    const pending = pendingOf(message)!;
    expect(approvalTitle(pending)).toBe(message.card!.title);
    expect(approvalReason(pending)).toEqual({ held: "Earlier, this chat read outside content (web page)." });
    expect(approvalGrants(pending, { desktop: true, hasBot: true })).toEqual({ always: false, exact: false, forTask: false, forRoutine: false });
    const markup = waiting(message, "Fixture bot");
    expect(markup).toContain("Morning pictures");
    expect(markup).toContain("Earlier, this chat read outside content (web page).");
  });
});

it("a start refusal after Allow leaves the settled card with the reason and no second approval button", () => {
  const message: Message = { id: "cmd", at: 1, role: "bot", kind: "options",
    card: { title: "Command", subtitle: "pwd", tool: "Bash", answered: "allow", startFailed: true, options: ["Allow", "Deny"] } };
  const html = renderToStaticMarkup(createElement(ApprovalCard, { message }));
  expect(html).toContain("The bot may ask again.");
  expect(html).not.toContain("<button");
});
