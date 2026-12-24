// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 grant-fold (Astra High on b8db9cd340, fold-words.ts:118): a prompt-guard
// card (a command that can wait for input nobody would see) must never say it
// is asked "every time". Full access skips that guard (autoVerdict below), so
// the owner can stop the asking by changing the level; "every time" is false.
// Same class (r9 self-review): an unreadable command that is not wipe-shaped
// runs under Full access (MAIN-RULING NOLIMITS-1022 H1), so its card must not
// promise it either. An unread call that is not a wipe runs under owner No
// limits (Astra r9 pass 2), so no card keeps the promise.
// Every cell renders the queue the composer mounts (PendingApprovalQueue).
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
import { autoVerdict } from "../../server/auto-approve";
import { classifyAsk } from "../../server/stop-line";
import { loadPlainApproval } from "@/lib/plain-approval";
import { pendingOf } from "./PendingApproval";
import { PendingApprovalQueue } from "./PendingApprovalQueue";

beforeAll(() => loadPlainApproval());
afterEach(() => { surface.desktop = true; surface.native = false; });

const BOT = { id: "b1", name: "Sable", autoApprove: false, threadId: "t1" } as unknown as Bot;
const EACH_TIME = "You’ll be asked about this every time. There is no “Stop asking for this” choice.";
const cls = (extra: Partial<CardClass>): CardClass => ({ reason: "stop-line", unattended: false, automated: false, keys: [], ...extra });
const UNREADABLE = {
  tool: "Bash", subtitle: 'eval "$(direnv hook zsh)"',
  cardClass: cls({ reason: "always-ask", rule: "unreadable", keys: [] }),
  why: { key: "ux.l1.why.unreadable", params: {} },
};
const PROMPT_GUARD = {
  tool: "Bash", subtitle: "sudo apt install jq",
  cardClass: cls({ reason: "prompt-guard", keys: [] }),
  why: { key: "ux.l1.why.promptGuard", params: {} },
};

function queue(card: Record<string, unknown>): string {
  const message = {
    id: "m1", role: "bot", kind: "options", at: 1, from: { botId: "b1", name: "Sable" },
    card: { title: "Approval", options: ["Allow", "Deny"], requestId: "req-1", ...card },
  } as unknown as Message;
  return renderToStaticMarkup(createElement(PendingApprovalQueue, { approvals: [pendingOf(message)], threadId: "t1", botFor: () => BOT, whoFor: () => "Sable", onCancelTurn: () => undefined }));
}
const noFoldLine = (html: string) => /<p data-no-fold[^>]*>([^<]*)<\/p>/.exec(html)?.[1];

describe("a prompt-guard card never promises it asks every time", () => {
  it("WPG-truth: the server runs the same command under Full access, so the asking can stop", () => {
    expect(autoVerdict({ autoApprove: true }, "Bash", "sudo apt install jq").source).toBe("prompt-guard");
    expect(autoVerdict({ autoApprove: true, fullAccess: true }, "Bash", "sudo apt install jq").source).toBe("full-access");
  });
  const CELLS: Array<[string, { desktop: boolean | undefined; native: boolean }]> = [
    ["desktop", { desktop: true, native: false }],
    ["phone bar", { desktop: false, native: true }],
    ["browser pairing", { desktop: false, native: false }],
    ["surface not yet known", { desktop: undefined, native: false }],
  ];
  it.each(CELLS)("WPG-line %s: no every-time line on a prompt-guard card", (_name, where) => {
    surface.desktop = where.desktop; surface.native = where.native;
    const html = queue(PROMPT_GUARD);
    expect(noFoldLine(html)).not.toBe(EACH_TIME);
    expect(html).not.toMatch(/asked about this every time/);
  });
  it("WPG-unreadable-truth: an unreadable command that is not wipe-shaped asks below Full access and runs under it", () => {
    const command = 'eval "$(direnv hook zsh)"', cwd = "/home/owner/repo";
    const call = { toolCall: { name: "shell", input: { command } }, toolKind: "execute" as const, engine: "acp" as const };
    const context = { fullAccessOrigin: "owner" as const, commandText: command, commandCwd: cwd, call, handedPins: new Map(),
      stopLine: classifyAsk({ ...call, tool: "shell", summary: command }, { cwd, home: "/home/owner", roots: [cwd], knownRecipients: new Set(), realpath: (path: string) => path }) };
    expect(autoVerdict({ autoApprove: true }, "shell", command, context)).toMatchObject({ approve: null, rule: "unreadable" });
    expect(autoVerdict({ autoApprove: true, fullAccess: true }, "shell", command, context).approve).toBeTruthy();
  });
  it.each(CELLS)("WPG-unreadable-line %s: no every-time line on an unreadable-command card", (_name, where) => {
    surface.desktop = where.desktop; surface.native = where.native;
    const html = queue(UNREADABLE);
    expect(noFoldLine(html)).not.toBe(EACH_TIME);
    expect(html).not.toMatch(/asked about this every time/);
  });
  it.each(CELLS)("WPG-unreadcall-line %s: no every-time line on an unread-call card either (No limits runs one that is not a wipe)", (_name, where) => {
    surface.desktop = where.desktop; surface.native = where.native;
    const html = queue({ tool: "WebFetch", subtitle: "https://example.test/feed", cardClass: cls({ reason: "unread-call" }), why: { key: "ux.l1.why.unreadCall", params: {} } });
    expect(noFoldLine(html)).not.toBe(EACH_TIME);
    expect(html).not.toMatch(/asked about this every time/);
  });
});
