import { expect, it, vi } from "vitest";
import { channelApprovalFixture } from "./testing/channel-approval-fixture.ts";
import { durableChannelApproval, TelegramApprovals, type TelegramApproval } from "./telegram-approvals.ts";
import { database } from "./database.ts";
import { updateRecord } from "./decision/records.ts";
import type { TelegramUpdate } from "./telegram-update.ts";
import { TelegramTransport } from "./telegram-transport.ts";
function fixture() {
  let now = 1;
  let pending: TelegramApproval[] = [channelApprovalFixture({ id: "request-card", fingerprint: "exact-action", summary: "Write fixture.txt" })];
  const resolve = vi.fn(async () => true);
  const sendMessage = vi.fn(async (_input: any) => ({ chatId: "7", messageId: 19 }));
  const answerCallbackQuery = vi.fn(async (_input: any) => {});
  const settleApprovalMessage = vi.fn(async (_input: any) => {});
  const manager = new TelegramApprovals({ pending: () => pending, resolve }, { sendMessage, answerCallbackQuery, settleApprovalMessage }, () => now);
  const owner = { senderId: "7", chatId: "7" }, signal = new AbortController().signal;
  const publish = () => manager.publish(owner, () => true, signal);
  const callback = (patch: Partial<Extract<TelegramUpdate, { kind: "callback" }>> = {}) => manager.answer({ updateId: 2, kind: "callback", callbackId: "callback", senderId: "7", chatId: "7", messageId: 19, data: sendMessage.mock.calls[0][0].buttons[0].data, ...patch }, owner, () => true, signal);
  return { manager, resolve, sendMessage, answerCallbackQuery, settleApprovalMessage, publish, callback,
    change: () => { pending = [{ ...pending[0], fingerprint: "changed-action" }]; },
    remove: () => { pending = []; }, expire: () => { now += 600001; } };
}
it("publishes only a live registered approval with its exact durable identity", async () => {
  const approval = channelApprovalFixture({ id: "guard-card", fingerprint: "guard", summary: "Write fixture.txt" });
  const sendMessage = vi.fn(async () => ({ chatId: "7", messageId: 19 }));
  let pending: TelegramApproval[] = [];
  const manager = new TelegramApprovals({ pending: () => pending, resolve: vi.fn(async () => true) }, { sendMessage, answerCallbackQuery: vi.fn(async () => {}) });
  const publish = () => manager.publish({ senderId: "7", chatId: "7" }, () => true, new AbortController().signal);
  for (const patch of [{ approvalId: undefined }, { requestRef: "foreign" }, { actionHash: "foreign" }, { id: "copied-card" }]) {
    pending = [{ ...approval, ...patch }];
    await publish();
    expect(sendMessage).not.toHaveBeenCalled();
  }
  expect(durableChannelApproval(approval)).toBe(true);
  pending = [approval];
  await publish();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  updateRecord(database(), approval.approvalId, { state: "cancelled", settled_at: 1 });
  expect(durableChannelApproval(approval)).toBe(false);
  manager.clear();
  await publish();
  expect(sendMessage).toHaveBeenCalledTimes(1);
});
it("owner button authorizes exactly once; never auto-resends offers", async () => {
  const f = fixture(); await f.publish(); await f.publish();
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  await f.callback(); await f.callback();
  expect(f.resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "request-card", fingerprint: "exact-action" }), "allow");
});
it("deny button uses the same single-action binding", async () => {
  const f = fixture(); await f.publish(); await f.callback({ data: f.sendMessage.mock.calls[0][0].buttons[1].data });
  expect(f.resolve).toHaveBeenCalledWith(expect.anything(), "deny");
});
it.each(["sender", "chat", "message", "forged", "changed", "resolved", "revoked"])("rejects %s callbacks", async scenario => {
  const f = fixture(); await f.publish();
  const patch: any = scenario === "sender" ? { senderId: "8" } : scenario === "chat" ? { chatId: "8" }
    : scenario === "message" ? { messageId: 20 } : scenario === "forged" ? { data: "forged:a" } : {};
  if (scenario === "changed") f.change();
  if (scenario === "resolved") f.remove();
  if (scenario === "revoked") f.manager.clear();
  await f.callback(patch); expect(f.resolve).not.toHaveBeenCalled();
});
it("uncertain delivery never yields an actionable callback or automatic resend", async () => {
  const f = fixture(); f.sendMessage.mockRejectedValueOnce(new Error("offline"));
  await expect(f.publish()).rejects.toThrow("offline"); await f.publish(); await f.callback();
  expect(f.sendMessage).toHaveBeenCalledTimes(1); expect(f.resolve).not.toHaveBeenCalled();
});
it("exception after approval consumption cannot retry the action", async () => {
  const f = fixture(); f.resolve.mockRejectedValueOnce(new Error("uncertain"));
  await f.publish(); await f.callback(); await f.callback(); expect(f.resolve).toHaveBeenCalledTimes(1);
});
it("settles denied card once and repeats the actual result for a second click", async () => {
  const f = fixture(); await f.publish(); const data = f.sendMessage.mock.calls[0][0].buttons[1].data;
  await f.callback({ data }); f.remove(); await f.publish(); await f.callback({ data });
  expect(f.settleApprovalMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "7", messageId: 19, text: "Write fixture.txt\n\nDenied." }));
  expect(f.answerCallbackQuery.mock.calls.at(-1)![0].text).toBe("Denied.");
  expect(f.resolve).toHaveBeenCalledTimes(1);
});
it("an approval button still works past 31 minutes", async () => {
  const f = fixture(); await f.publish(); f.expire(); await f.publish(); await f.callback();
  expect(f.settleApprovalMessage).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Expired.") }));
  expect(f.resolve).toHaveBeenCalledTimes(1); expect(f.sendMessage).toHaveBeenCalledTimes(1);
});
it("an unknown outcome keeps its offer past the cap while the card waits, so no fresh buttons come back", async () => {
  const f = fixture(); f.resolve.mockRejectedValueOnce(new Error("uncertain"));
  await f.publish(); await f.callback(); await f.publish();
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
});
it("card edit failure does not undo or repeat an allowed decision", async () => {
  const f = fixture(); f.settleApprovalMessage.mockRejectedValueOnce(new Error("offline"));
  await f.publish(); await f.callback(); await f.callback();
  expect(f.resolve).toHaveBeenCalledTimes(1);
  expect(f.answerCallbackQuery.mock.calls.at(-1)![0].text).toBe("Allowed once.");
});

// ── the stop line: Allow for this task ─────────────────────────────────
it("offers Allow for this task only on a stop-line card, and passes it through", async () => {
  const resolve = vi.fn(async () => true);
  const sendMessage = vi.fn(async (_input: any) => ({ chatId: "7", messageId: 19 }));
  const answerCallbackQuery = vi.fn(async (_input: any) => {});
  const pending: TelegramApproval[] = [channelApprovalFixture({ id: "stop-card", fingerprint: "exact", summary: "Delete 1 item outside its folder: ~/Documents/old", taskAllow: true })];
  const manager = new TelegramApprovals({ pending: () => pending, resolve }, { sendMessage, answerCallbackQuery }, () => 1);
  const owner = { senderId: "7", chatId: "7" }, signal = new AbortController().signal;
  await manager.publish(owner, () => true, signal);
  const sent = sendMessage.mock.calls[0][0];
  expect(sent.buttons.map((b: { text: string }) => b.text)).toEqual(["Approve once", "Allow for this task", "Deny"]);
  expect(sent.text).toContain("for the rest of this task");
  await manager.answer({ updateId: 2, kind: "callback", callbackId: "cb", senderId: "7", chatId: "7", messageId: 19, data: sent.buttons[1].data }, owner, () => true, signal);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "stop-card" }), "allow", true);
  expect(answerCallbackQuery.mock.calls.at(-1)![0].text).toBe("Allowed for this task.");
});
it("a three-button card reaches Telegram through the real transport, and so does the card behind it", async () => {
  const sent: any[] = [];
  const transport = new TelegramTransport({ token: `1234:${"a".repeat(30)}`, fetch: (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: sent.length, chat: { id: 7 } } });
  }) as unknown as typeof fetch });
  const pending: TelegramApproval[] = [
    channelApprovalFixture({ id: "pay-card", fingerprint: "one", summary: "Pay 20 euro", taskAllow: true }),
    channelApprovalFixture({ id: "next-card", fingerprint: "two", summary: "Run a command" }),
  ];
  const manager = new TelegramApprovals({ pending: () => pending, resolve: async () => true }, transport, () => 1);
  await manager.publish({ senderId: "7", chatId: "7" }, () => true, new AbortController().signal).catch(() => undefined);
  expect(sent.map(message => message.reply_markup.inline_keyboard.flat().map((button: { text: string }) => button.text)))
    .toEqual([["Approve once", "Allow for this task", "Deny"], ["Approve once", "Deny"]]);
});
it("refuses a forged task tap on a card that never offered it", async () => {
  const f = fixture(); await f.publish();
  expect(f.sendMessage.mock.calls[0][0].buttons).toHaveLength(2);
  const nonce = String(f.sendMessage.mock.calls[0][0].buttons[0].data).split(":")[0];
  await f.callback({ data: `${nonce}:t` });
  expect(f.resolve).not.toHaveBeenCalled();
  // and it did not use up the real buttons
  await f.callback();
  expect(f.resolve).toHaveBeenCalledExactlyOnceWith(expect.anything(), "allow");
});

// ── questions (0.1.52 ASK3) ──────────────────────────────────────────────

function questionFixture(questions: NonNullable<TelegramApproval["questions"]>) {
  let now = 1;
  let pending: TelegramApproval[] = [channelApprovalFixture({ id: "question-card", fingerprint: "exact-question", summary: "Ember has a question", questions })];
  const resolve = vi.fn(async () => true);
  const answer = vi.fn(async (_approval: TelegramApproval, _reply: unknown) => ({ ok: true as const }));
  let nextMessageId = 19;
  const sendMessage = vi.fn(async (_input: any) => ({ chatId: "7", messageId: nextMessageId++ }));
  const answerCallbackQuery = vi.fn(async (_input: any) => {});
  const settleApprovalMessage = vi.fn(async (_input: any) => {});
  const editQuestionMessage = vi.fn(async (_input: any) => {});
  const manager = new TelegramApprovals({ pending: () => pending, resolve, answer }, { sendMessage, answerCallbackQuery, settleApprovalMessage, editQuestionMessage }, () => now);
  const owner = { senderId: "7", chatId: "7" }, signal = new AbortController().signal;
  const publish = () => manager.publish(owner, () => true, signal);
  /** the keyboard of the latest sent question, flattened */
  const buttons = (): Array<{ text: string; data: string }> => [...sendMessage.mock.calls].reverse().find(call => call[0].keyboard)![0].keyboard.flat();
  const button = (text: string) => { const found = buttons().find(item => item.text === text || item.text.endsWith(` ${text}`)); if (!found) throw new Error(`no button ${text}`); return found; };
  /** the Telegram message id of the latest question (ids are handed out in send order from 19) */
  const questionMessageId = () => 19 + sendMessage.mock.calls.map(call => Boolean(call[0].keyboard)).lastIndexOf(true);
  const tap = (data: string, messageId = questionMessageId()) => manager.answer({ updateId: 2, kind: "callback", callbackId: "callback", senderId: "7", chatId: "7", messageId, data }, owner, () => true, signal);
  const say = (text: string, patch: Record<string, unknown> = {}) => manager.captureText({ updateId: 3, kind: "message", transport: "telegram", origin: "channel", untrusted: true, chatId: "7", chatType: "private", senderId: "7", messageId: 40, timestampSeconds: 1, forwarded: false, text, ...patch } as any, owner, () => true, signal);
  return { manager, answer, resolve, sendMessage, answerCallbackQuery, settleApprovalMessage, editQuestionMessage, publish, buttons, button, tap, say,
    remove: () => { pending = []; }, expire: () => { now += 30 * 60000 + 1; }, lastToast: () => answerCallbackQuery.mock.calls.at(-1)![0].text as string };
}
const single = { id: "q1", question: "Which format should the report use?", header: "Format", options: [{ label: "Summary", description: "A short overview" }, { label: "Detailed" }], multiSelect: false, allowOther: true };
const multi = { id: "q2", question: "Which sections?", options: [{ label: "Intro" }, { label: "Outro" }], multiSelect: true, allowOther: true };
const closed = { id: "q3", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false, allowOther: false };

it("publishes a question with one button per option, numbered text, and the desktop card's answer path", async () => {
  const f = questionFixture([single]); await f.publish(); await f.publish();
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  const sent = f.sendMessage.mock.calls[0][0];
  expect(sent.text).toContain("Ember has a question\nFormat: Which format should the report use?\n\n1. Summary: A short overview\n2. Detailed");
  expect(sent.text).not.toMatch(/expires in/i);
  expect(sent.keyboard.map((row: any[]) => row.map(item => item.text))).toEqual([["Summary"], ["Detailed"], ["Reply with text", "Skip question"]]);
  for (const item of f.buttons()) expect(Buffer.byteLength(item.data)).toBeLessThanOrEqual(64);
  await f.tap(f.button("Detailed").data);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "question-card", fingerprint: "exact-question" }), { behavior: "answer", answers: [{ id: "q1", selected: ["Detailed"] }] });
  expect(f.lastToast()).toBe("Answered.");
  expect(f.settleApprovalMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 19, text: expect.stringContaining("Answered.") }));
  await f.tap(f.button("Summary").data);
  expect(f.answer).toHaveBeenCalledTimes(1);
  expect(f.lastToast()).toBe("Answered.");
});
it("multi-select toggles redraw the keyboard and Submit delivers every pick at once", async () => {
  const f = questionFixture([multi]); await f.publish();
  expect(f.sendMessage.mock.calls[0][0].keyboard.map((row: any[]) => row.map(item => item.text))).toEqual([["☐ Intro"], ["☐ Outro"], ["Reply with text", "Submit", "Skip question"]]);
  await f.tap(f.button("Submit").data);
  expect(f.lastToast()).toBe("Pick at least one option first.");
  expect(f.answer).not.toHaveBeenCalled();
  await f.tap(f.button("Intro").data);
  expect(f.lastToast()).toBe("Selected: Intro");
  expect(f.editQuestionMessage).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 19, keyboard: expect.arrayContaining([[expect.objectContaining({ text: "☑ Intro" })]]) }));
  await f.tap(f.button("Outro").data); await f.tap(f.button("Intro").data);
  expect(f.lastToast()).toBe("Selected: Outro");
  await f.tap(f.button("Submit").data);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { behavior: "answer", answers: [{ id: "q2", selected: ["Outro"] }] });
});
it("'Reply with text' makes the owner's next message the answer, never a new prompt", async () => {
  const f = questionFixture([single]); await f.publish();
  expect(await f.say("stray text before tapping")).toBe(false);
  await f.tap(f.button("Reply with text").data);
  expect(f.lastToast()).toContain("Reply in this chat");
  expect(await f.say("hello", { senderId: "8" })).toBe(false); // not the owner
  expect(await f.say("x".repeat(2001))).toBe(true); // too long: kept waiting, told why
  expect(f.answer).not.toHaveBeenCalled();
  expect(f.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining("longer than 2,000"), replyToMessageId: 40 }));
  expect(await f.say("A one-page brief for the board")).toBe(true);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { behavior: "answer", answers: [{ id: "q1", selected: [], other: "A one-page brief for the board" }] });
  expect(f.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Answered.", replyToMessageId: 40 }));
  expect(await f.say("another message")).toBe(false); // capture is spent
});
it("/cancel disarms text capture, and a multi-select keeps the note beside its picks", async () => {
  const f = questionFixture([multi]); await f.publish();
  await f.tap(f.button("Reply with text").data);
  expect(await f.say("/cancel")).toBe(true);
  expect(await f.say("not captured")).toBe(false);
  await f.tap(f.button("Reply with text").data);
  expect(await f.say("and the appendix")).toBe(true);
  expect(f.editQuestionMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining("Your words: and the appendix") }));
  await f.tap(f.button("Intro").data);
  await f.tap(f.button("Submit").data);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { behavior: "answer", answers: [{ id: "q2", selected: ["Intro"], other: "and the appendix" }] });
});
it("asks several questions one message at a time and delivers the whole answer once", async () => {
  const f = questionFixture([closed, single]); await f.publish();
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  expect(f.sendMessage.mock.calls[0][0].text).toContain("Ember has a question (1/2)");
  expect(f.sendMessage.mock.calls[0][0].keyboard.map((row: any[]) => row.map(item => item.text))).toEqual([["Yes"], ["No"], ["Skip question"]]);
  await f.tap(f.button("Yes").data);
  expect(f.lastToast()).toBe("Noted: Yes");
  expect(f.answer).not.toHaveBeenCalled();
  expect(f.settleApprovalMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 19, text: expect.stringContaining("Your answer: Yes") }));
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
  expect(f.sendMessage.mock.calls[1][0].text).toContain("(2/2)");
  // a stale tap on the first message does nothing
  await f.tap(`${f.button("Summary").data.slice(0, 48)}:q0:o1`, 19);
  expect(f.answer).not.toHaveBeenCalled();
  await f.tap(f.button("Summary").data);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { behavior: "answer", answers: [{ id: "q3", selected: ["Yes"] }, { id: "q1", selected: ["Summary"] }] });
  expect(f.settleApprovalMessage).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 20, text: expect.stringContaining("Answered.") }));
});
it("Skip tells the bot nobody answered, exactly once, and a delivery error is reported not retried", async () => {
  const f = questionFixture([closed]); await f.publish();
  await f.tap(f.button("Skip question").data); await f.tap(f.button("Skip question").data);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(expect.anything(), { behavior: "skip" });
  expect(f.lastToast()).toContain("Skipped");

  const g = questionFixture([closed]); g.answer.mockResolvedValueOnce({ ok: false, error: "This question was already settled." } as any); await g.publish();
  await g.tap(g.button("No").data); await g.tap(g.button("No").data);
  expect(g.answer).toHaveBeenCalledTimes(1);
  expect(g.lastToast()).toBe("Not delivered: This question was already settled.");
});
it("rejects forged, foreign and stale question taps, takes one past 31 minutes, and never answers a question that left the card list", async () => {
  const f = questionFixture([closed]); await f.publish();
  const data = f.button("Yes").data;
  await f.tap("f".repeat(48) + ":q0:o0"); await f.tap(data.replace(/:o0$/, ":o7")); await f.tap(data, 18);
  await f.manager.answer({ updateId: 2, kind: "callback", callbackId: "c", senderId: "8", chatId: "7", messageId: 19, data }, { senderId: "7", chatId: "7" }, () => true, new AbortController().signal);
  expect(f.answer).not.toHaveBeenCalled();
  f.remove(); await f.tap(data); expect(f.answer).not.toHaveBeenCalled();

  const g = questionFixture([closed]); await g.publish(); g.expire(); await g.publish();
  expect(g.sendMessage.mock.calls[0][0].text).not.toMatch(/expires in/i);
  await g.tap(g.button("Yes").data); expect(g.answer).toHaveBeenCalledTimes(1);
});
it("keeps a question in-app when it cannot be shown whole or when the harness offers no answer path", async () => {
  const wide = { ...closed, question: "x".repeat(2000), options: Array.from({ length: 10 }, (_, i) => ({ label: `Option ${i}`, description: "y".repeat(200) })) };
  const f = questionFixture([wide]); await f.publish();
  expect(f.sendMessage).not.toHaveBeenCalled();
  const manager = new TelegramApprovals({ pending: () => [channelApprovalFixture({ id: "q", fingerprint: "f", summary: "Ember has a question", questions: [closed] })], resolve: vi.fn(async () => true) }, { sendMessage: f.sendMessage, answerCallbackQuery: f.answerCallbackQuery }, () => 1);
  await manager.publish({ senderId: "7", chatId: "7" }, () => true, new AbortController().signal);
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("a held server accepts neither a bare number nor a stale offer on Telegram", async () => {
  const t = questionFixture([{ ...closed, options: [{ label: "Approve" }] }]);
  await t.publish();
  const old = t.button("Approve");
  expect(await t.say("1")).toBe(false);
  expect(await t.say("yes")).toBe(false);
  t.remove();
  await t.tap(old.data);
  expect(t.answer).not.toHaveBeenCalled();
});
