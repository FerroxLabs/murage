// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// D7, by the real click: the connected chat row (the component ChatView draws) is rendered, the Send again button is pressed, and exactly one action
// reaches dispatch: the ORIGINAL words (never the nearest user row), the intended thread, a fresh send id. A room's row never has the button.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { ChatResendNote, RoomResendNote } from "./ResendNote";
import { setLocale, t } from "@/lib/i18n";
import { FUIGO_SIGN_IN_SENTENCES } from "../../shared/fuigo-sign-in";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); });

const line = "The AI may already be working on this message, so Murage did not send it twice. Use Send again to send it now.";
const user = (id: string, at: number, text: string, extra: object = {}) => ({ id, at, role: "user", kind: "text", text, ...extra }) as Message;
const refusal = (resendOf: Message["resendOf"], from?: Message["from"]) => ({ id: "n1", at: 9, role: "bot", kind: "activity", memoryNote: "resend", resendOf, ...(from ? { from } : {}), tool: { name: line, ok: true } }) as Message;
const button = () => document.querySelector<HTMLButtonElement>('[data-testid="resend-note-send-again"]');
const click = async () => { act(() => { button()!.click(); }); await settle(); };

describe("Send again, by the real click", () => {
  // [A, B, refusal-for-A]: B was sent while A's turn ran (the steer queue), so it sits above the row the refused turn posts when it ENDS
  const A = user("uA", 1, "message A", { origin: "desktop" }), B = user("uB", 2, "message B", { origin: "desktop" });

  // DESIGN-FENCEPOST-1216 delayed D7: the action names A's row (resendNote) and carries no words; the server reads A's line and claims the row
  it("chat: one click dispatches ONE reference-only send of A's row, to the chat's thread, under a fresh send id, with no words", async () => {
    const dispatch = vi.fn();
    const note = refusal({ messageId: "uA", threadId: "thread-1", botId: "bot-1" });
    mount(h(ChatResendNote, { messages: [A, B, note], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh-1", dispatch }));
    await click();
    await click(); // the button is spent after one press
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "bot-1", text: "", sendId: "fresh-1", threadId: "thread-1", resendNote: "n1" }));
    expect(JSON.stringify(dispatch.mock.calls[0][0])).not.toMatch(/message [AB]/);
  });

  it("room: the row says the message was not sent and has no Send again, even for a stored row that names an owner message", async () => {
    const note = refusal({ messageId: "uA", threadId: "th1", botId: "m1" }, { botId: "m1", name: "Ada", color: "coral" });
    const props = { note, transcript: [A, B, note], memberIds: ["m1"], roomBusy: false, groupId: "room", threadId: "th1", mintSendId: () => "fresh", dispatch: vi.fn() };
    mount(h(RoomResendNote, props));
    expect(button()).toBeNull();
    expect(document.querySelector('[data-testid="resend-note"]')!.textContent).toContain(t("engine.submission.afterSubmissionUncertain"));
    expect(document.body.textContent).not.toContain(line);
  });

  it("offers nothing when the source cannot be resolved (not loaded, another conversation, a picture, an old row)", async () => {
    const dispatch = vi.fn();
    const offered = (messages: Message[], note: Message) => { cleanup(); mount(h(ChatResendNote, { messages, note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "x", dispatch })); return button() !== null; };
    expect(offered([B], refusal({ messageId: "uA", threadId: "thread-1", botId: "bot-1" }))).toBe(false);
    expect(offered([A], refusal({ messageId: "uA", threadId: "elsewhere", botId: "bot-1" }))).toBe(false);
    expect(offered([user("uA", 1, "with a picture", { attachments: [{ kind: "image", path: "p.png", mime: "image/png" }] })], refusal({ messageId: "uA", threadId: "thread-1", botId: "bot-1" }))).toBe(false);
    expect(offered([A], refusal(undefined))).toBe(false);
    expect(offered([A], refusal({ messageId: "uA", threadId: "thread-1", botId: "bot-1" }))).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // L1/A4 with delayed D7 (DESIGN-FENCEPOST-1216 C): the press IS the claim (one reference-only send the server claims and accepts together);
  // its receipt spends the row, a 409 says nothing was sent, any other failure gives the button back, and a spent row is disabled after a reload
  describe("claimed once", () => {
    const base = refusal({ messageId: "uA", threadId: "thread-1", botId: "bot-1" });
    type Sent = { onReceipt?: () => void; onError?: (error: unknown) => boolean | void };
    const render = (note: Message, dispatch: (a: Sent) => void) =>
      mount(h(ChatResendNote, { messages: [A, B, note], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh-x", dispatch: dispatch as never }));
    it("a receipt spends the row after one send; after a reload the used row is disabled and a second press sends nothing", async () => {
      const dispatch = vi.fn((a: Sent) => a.onReceipt?.());
      render(base, dispatch);
      await click();
      expect(dispatch).toHaveBeenCalledTimes(1);
      cleanup(); // the person reloads: the server row now says resendUsed
      render({ ...base, resendUsed: true } as Message, dispatch);
      expect(button()!.disabled).toBe(true);
      await click();
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
    it("a refusal (409: used elsewhere, or a Forget recorded the line) says nothing was sent", async () => {
      const dispatch = vi.fn((a: Sent) => { a.onError?.(Object.assign(new Error("forget_held"), { status: 409 })); });
      render(base, dispatch);
      await click();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="resend-note-used"]')).not.toBeNull();
      expect(button()!.disabled).toBe(true);
    });
    it.each(["en", "de"])("a sign-in Fuigo cannot use yet (409 before the claim), in %s: the row says so and keeps its button", async (language) => {
      await setLocale(language);
      try {
        const body = { error: FUIGO_SIGN_IN_SENTENCES.chatgpt };
        // as the API throws it (state/store.tsx apiCore): the message in the app's language, the server's own sentence in the body
        const dispatch = vi.fn((a: Sent) => { expect(a.onError?.(Object.assign(new Error(t("fuigoSignIn.chatgpt")), { status: 409, body })), "said in the row, not a second time").toBe(true); });
        render(base, dispatch);
        await click();
        expect(document.querySelector('[data-testid="resend-note"]')!.textContent).toContain(t("fuigoSignIn.chatgpt"));
        expect(document.querySelector('[data-testid="resend-note-used"]')).toBeNull();
        expect(button()!.disabled).toBe(false);
        await click(); // another model was picked meanwhile
        expect(dispatch).toHaveBeenCalledTimes(2);
      } finally { await setLocale("en"); }
    });
    it("any other failure gives the button back with one line", async () => {
      const dispatch = vi.fn((a: Sent) => { a.onError?.(Object.assign(new Error("bad gateway"), { status: 502 })); });
      render(base, dispatch);
      await click();
      expect(button()!.disabled).toBe(false);
      expect(document.querySelector('[data-testid="resend-note-failed"]')).not.toBeNull();
    });
    // DELAYED-D7 (base RED): screen A presses, its claim answer is delayed, screen B's Forget commits, then A hears back. Before the fix A then
    // dispatched its cached copy of the words under a fresh send id; now the press only ever names the row, so nothing A holds can carry them.
    it("DELAYED-D7 a press whose answer comes back after a Forget never carries the words: every action names the row only", async () => {
      let answer!: (claimed: boolean) => void;
      const claim = () => new Promise<boolean>((resolve) => { answer = resolve; });
      const dispatch = vi.fn();
      mount(h(ChatResendNote, { messages: [A, B, base], note: base, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh-late", dispatch, claim } as never));
      await click();
      await act(async () => { answer?.(true); }); // screen B's Forget has committed by now; the delayed claim answers "claimed"
      await settle();
      const sent = dispatch.mock.calls.map(([action]) => action as { text: string; resendNote?: string });
      expect({ actions: sent.length, words: sent.filter((action) => JSON.stringify(action).includes("message A")).length, byRow: sent.every((action) => action.text === "" && action.resendNote === "n1") })
        .toEqual({ actions: 1, words: 0, byRow: true });
    });
  });

  it("M2: the row with no button shows the uncertain copy, not the offer that promises one", async () => {
    const dispatch = vi.fn();
    const note = refusal({ messageId: "gone", threadId: "thread-1", botId: "bot-1" });
    mount(h(ChatResendNote, { messages: [A], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "x", dispatch }));
    expect(button()).toBeNull();
    expect(document.querySelector('[data-testid="resend-note"]')!.textContent).toContain(t("engine.submission.afterSubmissionUncertain"));
    expect(document.body.textContent).not.toContain(line);
  });
});
