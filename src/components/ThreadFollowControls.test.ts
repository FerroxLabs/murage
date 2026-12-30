// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.4 SL-K / SL-I in the window: what the owner sees for chats that follow
// their bot, the limit offer card, Refresh permissions and limit waits.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { scheduleAt } from "@/lib/routine-calendar";
import { pendingApprovals } from "./PendingApproval";
import { PermissionModeMenu } from "./PermissionModeMenu";
import { isLimitOfferCard, LimitOfferCard, limitChoiceSettled, limitWaitLabel } from "./ThreadFollowControls";
import { ownModelChats, ownModelLine } from "./BotModelRows";

const limitCard = (answered?: string): Message => ({
  id: "m1", role: "bot", kind: "options", text: "", ts: 0,
  card: {
    title: "Claude is at its limit until 3:00 PM.", subtitle: "Pick an engine to answer your message now, or wait for the limit to reset.",
    options: ["Codex (your plan)", "Wait"], requestId: "limit-1", tool: "murage_limit_offer", ...(answered ? { answered } : {}),
    limitOffer: { sourceMessageId: "u1", from: { instanceId: "claude", model: "opus" }, resetsAt: null, choices: [{ label: "Codex (your plan)", selection: { instanceId: "codex", model: "gpt" }, billing: "own-subscription" }], nextTimeLabel: "Also use it next time", routinesLabel: "Also for routines" },
  },
} as unknown as Message);

describe("chats that follow their bot", () => {
  it("counts only chats with a model of their own and says so", () => {
    expect(ownModelChats({ tasks: [{ followsBotModel: true }, { followsBotModel: false }, { followsBotModel: false }] as never })).toBe(2);
    expect(ownModelLine(2)).toBe("2 chats use their own model");
    expect(ownModelLine(1)).toBe("1 chat uses its own model");
  });
});

describe("the limit offer card", () => {
  it("is its own card, never a permission waiting in the approval queue or read out on a call", () => {
    expect(isLimitOfferCard(limitCard())).toBe(true);
    expect(pendingApprovals([limitCard()])).toEqual([]);
  });
});

describe("Refresh permissions", () => {
  it("sits under the levels in the composer's menu when the composer passes it", () => {
    const html = renderToStaticMarkup(createElement(PermissionModeMenu, { botName: "Ember", current: "ask", desktop: true, onPick: () => {}, footer: createElement("div", { "data-refresh-permissions": "" }, "Refresh permissions") }));
    expect(html).toContain("Refresh permissions");
  });
});

describe("routine limit waits", () => {
  it("names the engine a run is waiting on", () => {
    expect(limitWaitLabel("engine:claude", [{ instanceId: "claude", displayName: "Claude Code" }])).toBe("waiting for the limit on Claude Code to reset");
    expect(limitWaitLabel("connection:abc", [])).toBe("waiting for the limit on a connected account to reset");
  });
  it("a limit reset routine is not moved by dragging its marker", () => {
    expect(scheduleAt({ type: "limit_reset", engineKey: "engine:claude" }, 0, 1000)).toEqual({ type: "limit_reset", engineKey: "engine:claude" });
  });
});

// Application recovery preserves the terminal approval while offering its same choice again.
it("keeps an accepted limit choice usable until its application completes", () => {
  const message = limitCard("Answered");
  expect(limitChoiceSettled(message)).toBe(true);
  message.limitApplication = { optionIndex: 0, nextTime: true, routines: false };
  expect(limitChoiceSettled(message)).toBe(false);
  delete message.limitApplication;
  expect(limitChoiceSettled(message)).toBe(true);
});

it("renders only the accepted retry choice with its saved flags", () => {
  const message = limitCard("Answered");
  const closed = renderToStaticMarkup(createElement(LimitOfferCard, { threadId: "thread", message }));
  expect(closed).not.toContain("<button");
  message.limitApplication = { optionIndex: 0, nextTime: true, routines: true };
  const pending = renderToStaticMarkup(createElement(LimitOfferCard, { threadId: "thread", message }));
  expect(pending.match(/<button/g)).toHaveLength(1);
  expect(pending).toContain("Codex (your plan)");
  expect(pending).toContain('checked=""');
  expect(pending).toContain('disabled=""');
});

it("renders an owner's named option and keeps a projected choice usable without a selection reference", () => {
  const message = limitCard();
  const instances = [{ instanceId: "codex", displayName: "Fixture notebook" }];
  const render = () => renderToStaticMarkup(createElement(LimitOfferCard, { threadId: "thread", message, instances }));
  expect(render()).toContain("Fixture notebook (your plan)");
  const choice = message.card!.limitOffer!.choices[0]!;
  Reflect.deleteProperty(choice, "selection");
  message.card!.options[0] = "Account 1 (your plan)";
  expect(() => render()).not.toThrow();
  expect(render()).toContain("Account 1 (your plan)");
});

it("a settled Wait explains the hold instead of offering a closed choice", () => {
  const message = limitCard("Wait");
  const render = () => renderToStaticMarkup(createElement(LimitOfferCard, { threadId: "thread", message }));
  expect(render()).toContain("extra charges");
  expect(render()).toContain("send it again");
  expect(render()).not.toContain("Pick an engine");
  message.card!.dismissed = true;
  expect(render()).not.toContain("Wait");
  expect(render()).not.toContain("send it again");
});

it("a selected engine replaces the invitation to resend", () => {
  const message = limitCard("Codex (your plan)");
  message.card!.subtitle = "When the limit resets, send it again.";
  const html = renderToStaticMarkup(createElement(LimitOfferCard, { threadId: "thread", message }));
  expect(html).toContain("Codex (your plan)");
  expect(html).not.toContain("send it again");
});
