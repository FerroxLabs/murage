// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// T6 (#36/#37): the grant fold on the approval card. #36: a card that offers
// no Stop asking choice says so in one line (or, on a browser pairing, where
// the choice is made), so a card with only Run is not a hidden choice. #37:
// the way into the fold is a button with its icon on its own line, never a
// link inside the why sentence. Every cell renders the queue the composer
// mounts (PendingApprovalQueue), on the surface the cell names.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const surface = vi.hoisted(() => ({ desktop: true as boolean | undefined, native: false }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => surface.desktop, useSurfaceState: () => ({ desktop: surface.desktop, confirmed: true }) }));
vi.mock("@/lib/native-shell", () => ({ inNativeShell: () => surface.native }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const store = { state: { bots: [], routines: [], instances: [] }, dispatch: () => undefined };
  return { ...actual, useStore: () => store, useStoreIfAny: () => store };
});

import type { Bot, Message } from "@/state/store";
import type { CardClass } from "../../shared/fold-scopes";
import { loadPlainApproval } from "@/lib/plain-approval";
import { pendingOf } from "./PendingApproval";
import { PendingApprovalQueue } from "./PendingApprovalQueue";

beforeAll(() => loadPlainApproval());
afterEach(() => { surface.desktop = true; surface.native = false; });

const BOT = { id: "b1", name: "Sable", autoApprove: false, threadId: "t1" } as unknown as Bot;
const ELSEWHERE = "To stop asking for this, answer on your computer or in the phone app.";
/** #36 (1.0.28): what the desktop says when a card has no lasting choice and its why-line gives only the reason for asking */
const ONCE = "Your answer counts for this one time only. Saved choices do not cover this kind of request.";
const cls = (extra: Partial<CardClass>): CardClass => ({ reason: "stop-line", unattended: false, automated: false, keys: [], ...extra });

/** a public post: its fold has a task row and an always row */
const FOLD = {
  tool: "other", subtitle: "post",
  cardClass: cls({ stop: { kind: "message", public: true, placed: true, places: 1 }, keys: ["taskAllowKey", "allowKey"] }),
  taskAllowKey: "stop:public:github:acme/site",
  allowKey: "stop:public:github:acme/site",
};
const FOLD_WHY = { key: "ux.l1.why.messagePublic", params: { bot: "Sable", where: "github:acme/site" } };
/** #36: a recurring command Murage cannot read; Run only, no standing key */
const RUN_ONLY = {
  tool: "Bash", subtitle: "./sync-reports.sh --nightly",
  cardClass: cls({ reason: "always-ask", rule: "unreadable", keys: [] }),
  why: { key: "ux.l1.why.unreadable", params: {} },
};

function queue(card: Record<string, unknown>): string {
  const message = {
    id: "m1", role: "bot", kind: "options", at: 1, from: { botId: "b1", name: "Sable" },
    card: { title: "Approval", options: ["Allow", "Deny"], requestId: "req-1", ...card },
  } as unknown as Message;
  return renderToStaticMarkup(createElement(PendingApprovalQueue, { approvals: [pendingOf(message)], threadId: "t1", botFor: () => BOT, whoFor: () => "Sable", onCancelTurn: () => undefined }));
}
const noFoldLine = (html: string) => /<p data-no-fold[^>]*>([^<]*)<\/p>/.exec(html)?.[1];
const stopAskingButton = (html: string) => /<button type="button" data-stop-asking[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0];

describe("#36 a card with no Stop asking choice says why it asks again", () => {
  // 1.0.24 grant-fold: an unreadable command that is not wipe-shaped runs under Full access (MAIN-RULING NOLIMITS-1022 H1),
  // so its card no longer promises "every time" (approval-grant-promptguard-1024.test.ts); it still offers no caret or Stop asking
  it("W36a desktop: a Run-only command offers no caret or Stop asking, says why, and makes no every-time promise", () => {
    const html = queue(RUN_ONLY);
    expect(noFoldLine(html)).toBe(ONCE);
    expect(html).not.toContain("data-fold-caret");
    expect(html).not.toContain("data-stop-asking");
  });
  it("W36a phone bar: the same on the bar", () => {
    surface.desktop = false; surface.native = true;
    expect(noFoldLine(queue(RUN_ONLY))).toBeUndefined();
  });
  it("W36b browser pairing: a card with fold rows says where Stop asking is chosen", () => {
    surface.desktop = false; surface.native = false;
    const html = queue({ ...FOLD, why: FOLD_WHY, lowRisk: true });
    expect(noFoldLine(html)).toBe(ELSEWHERE);
    expect(html).not.toContain("data-stop-asking");
  });
  // 1.0.24 grant-fold: owner No limits runs an unread call that is not a wipe, so this card no longer promises "every time" either
  it("W36a2 desktop: an unread call (no standing key) says why there is no choice, with no every-time promise either", () => {
    expect(noFoldLine(queue({ tool: "WebFetch", subtitle: "https://example.test/feed", cardClass: cls({ reason: "unread-call" }), why: { key: "ux.l1.why.unreadCall", params: {} } }))).toBe(ONCE);
  });
  // 1.0.28 #36: every other card whose why-line does not explain the missing choice
  it.each<[string, Record<string, unknown>]>([
    ["a folder listing the key guard holds", { cardClass: cls({ reason: "sensitive-guard" }), why: { key: "ux.l1.why.sensitiveGuard", params: {} } }],
    ["a command that may wait for input", { cardClass: cls({ reason: "prompt-guard" }), why: { key: "ux.l1.why.promptGuard", params: {} } }],
    ["a chat that read outside content", { cardClass: cls({ reason: "outside-turn" }), why: { key: "ux.l1.why.outsideContent", params: {} } }],
    ["a delete with no place to keep a choice for", { cardClass: cls({ stop: { kind: "delete", public: false, placed: false, places: 1 } }), why: { key: "ux.l1.why.deleteOutside", params: { bot: "Sable" } } }],
    ["an action no saved choice can name", { cardClass: cls({ reason: "no-grant" }), why: { key: "ux.l1.why.askOwner", params: { bot: "Sable" } } }],
  ])("W36d desktop: %s says why there is no lasting choice", (_name, card) => {
    expect(noFoldLine(queue({ tool: "Bash", subtitle: "ls -la ~/.aws", ...card }))).toBe(ONCE);
  });
  it("W36e a card held by the key guard is not said to read a key file: the guard holds a listing too", () => {
    const html = queue({ tool: "Bash", subtitle: "ls -la ~/.aws", cardClass: cls({ reason: "sensitive-guard" }), why: { key: "ux.l1.why.sensitiveGuard", params: {} } });
    expect(/<p data-why-line[^>]*>([^<]*)/.exec(html)?.[1]).toBe("This may reach keys or passwords, so Murage asks first.");
  });
  // W36c: every card that can stop asking another way, or that already says so, gets no line (one row each)
  const NO_LINE: Array<[string, Record<string, unknown>, { desktop?: boolean; native?: boolean }?]> = [
    ["fold offered on the desktop", { ...FOLD, why: FOLD_WHY }],
    ["surface not yet known", { ...FOLD, why: FOLD_WHY, lowRisk: true }, { desktop: undefined }],
    ["wipe: the why-line already explains the check", { ...RUN_ONLY, why: { key: "ux.l1.why.alwaysAsk", params: {} } }],
    ["someone new: counts as known once sent", { tool: "other", subtitle: "send", cardClass: cls({ stop: { kind: "message", public: false, placed: true, places: 1 } }), why: { key: "ux.l1.why.messageNew", params: { bot: "Sable", name: "Ada" } } }],
    ["destructive guard: Full access runs it", { ...RUN_ONLY, cardClass: cls({ reason: "destructive-guard" }), why: { key: "ux.l1.why.destructiveGuard", params: {} } }],
    ["unattended turn: an owner turn may offer Stop asking", { ...RUN_ONLY, cardClass: cls({ reason: "no-grant", unattended: true }), why: { key: "ux.l1.why.unattended", params: { bot: "Sable" } } }],
    ["Ask level: a level change stops it", { ...RUN_ONLY, cardClass: cls({ reason: "owner-switch" }), why: { key: "ux.l1.why.askOwner", params: { bot: "Sable" } } }],
    ["an older card with no class and no why-line", { tool: "Bash", subtitle: "./sync-reports.sh" }],
    ["browser pairing, only the computer may allow", { ...FOLD, why: FOLD_WHY }, { desktop: false }],
    ["a routine request (special)", { ...RUN_ONLY, tool: "schedule_routine", routineRequest: { version: 1, requestId: "req-1", botId: "b1", threadId: "t1", createdAt: 1, operation: { action: "create", routine: { name: "Backlog" } } } }],
  ];
  it.each(NO_LINE)("W36c no line: %s", (_name, card, where) => {
    if (where) { surface.desktop = where.desktop; surface.native = where.native ?? false; }
    expect(noFoldLine(queue(card))).toBeUndefined();
  });
});

describe("#37 Stop asking is a button, not a word in the why sentence", () => {
  it("W37a desktop: the control sits outside the why-line, as an outline pill with its icon", () => {
    const html = queue({ ...FOLD, why: FOLD_WHY });
    const why = /<p data-why-line[^>]*>[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";
    expect(why).not.toBe("");
    expect(why).not.toContain("data-stop-asking");
    const button = stopAskingButton(html) ?? "";
    expect(button).toMatch(/class="[^"]*\brounded-full\b[^"]*\bborder\b/);
    expect(button).toContain("<svg");
    expect(button).toContain("Stop asking for this");
    // the caret beside Run stays
    expect(html).toContain("data-fold-caret");
  });
  it("W37b desktop: a fold card with no why-line still offers Stop asking", () => {
    expect(stopAskingButton(queue(FOLD)) ?? "").toContain("Stop asking for this");
  });
  it("W37c phone bar: the fold stays in Details, with no button on the bar", () => {
    surface.desktop = false; surface.native = true;
    const html = queue({ ...FOLD, why: FOLD_WHY });
    expect(html).not.toContain("data-stop-asking");
    expect(html).toMatch(/>Details</);
  });
});

describe("Send again names the owner's answer only when the page knows it", () => {
  const line = (answered: string) => /<p role="status"[^>]*>([^<]*)<\/p>/.exec(queue({ tool: "Bash", subtitle: "ls", answered, deliveryRetry: "offered" }))?.[1];
  // a masked card carries its answer as the mask, or as nothing (server/transcript-page.ts)
  it.each(["«redacted»", ""])("a masked answer (%j) is never called Allow", answered => {
    expect(line(answered)).toBe("Your answer did not reach the bot. Nothing was run. The bot is still waiting.");
  });
  it.each([["Allowed", "Allow"], ["Denied", "Deny"]])("a known answer is named (%s)", (answered, word) => {
    expect(line(answered)).toBe(`Your answer (${word}) did not reach the bot. Nothing was run. The bot is still waiting.`);
  });
});
