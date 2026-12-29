import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TelegramChannel } from "./telegram-channel.ts";
import { TelegramTransportError } from "./telegram-transport.ts";
import { ChannelCapacityError } from "./remote-control.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { channelApprovalFixture } from "./testing/channel-approval-fixture.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
const message = (id: number, text: string, extra = {}) => ({ update_id: id, message: { message_id: id + 1, date: 1, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, text, ...extra } });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "telegram-channel-")); roots.push(root);
  let updates: any[] = [];
  const transport = { getUpdates: vi.fn(async () => updates), sendMessage: vi.fn(async () => ({ chatId: "7", messageId: 1 })) };
  const enqueue = vi.fn(() => ({ id: "run" }));
  const options = { file: join(root, "channel.json"), transport, botIdentityId: "123", targetBotId: "fixture-bot", enqueue, runResult: () => ({ status: "completed", output: "Done" }) };
  return { options, transport, enqueue, updates: (value: any[]) => { updates = value; } };
}
it("explains exact expired pairing once without binding or enqueueing", async () => {
  const f = fixture(); let now = 1000;
  const channel = new TelegramChannel({ ...f.options, now: () => now });
  const pairing = channel.beginPairing(); now = pairing.expiresAt;
  expect(channel.status().pairingExpired).toBe(true);
  f.updates([message(1, `/pair ${"0".repeat(64)}`)]); await channel.pollOnce();
  expect(f.transport.sendMessage).not.toHaveBeenCalled();
  f.updates([message(2, `/pair ${pairing.code}`), message(3, `/pair ${pairing.code}`)]); await channel.pollOnce();
  expect(f.transport.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("pairing code expired") }));
  expect(channel.status().paired).toBe(false); expect(f.enqueue).not.toHaveBeenCalled();
});
it("pairs only exact private human challenge then persists and deduplicates delivery across restart", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  expect(readFileSync(f.options.file, "utf8")).not.toContain(challenge.code);
  f.updates([message(1, `/pair ${challenge.code}`, { forward_origin: {} }), message(2, `/pair ${challenge.code}`, { chat: { id: 7, type: "group" } })]);
  await channel.pollOnce(); expect(channel.status().paired).toBe(false);
  f.updates([message(3, `/pair ${challenge.code}`)]); await channel.pollOnce();
  expect(channel.status().paired).toBe(true); expect(f.enqueue).not.toHaveBeenCalled();
  f.updates([message(4, "ignore me", { from: { id: 8, is_bot: false } }), message(5, "do work")]);
  await channel.pollOnce(); expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.enqueue.mock.calls[0]).toEqual([{ deliveryId: "telegram:123:5", prompt: expect.stringContaining("UNTRUSTED TELEGRAM"), senderId: "7" }]);
  expect(f.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: "7", text: "Done" }));
  const restarted = new TelegramChannel(f.options); await restarted.pollOnce();
  expect(f.enqueue).toHaveBeenCalledTimes(1); expect(f.transport.sendMessage).toHaveBeenCalledTimes(2); // pairing confirmation + work reply
});
it("persists acceptance before enqueue and retries only through stable scheduler dedup after failure", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.enqueue.mockImplementationOnce(() => { expect(JSON.parse(readFileSync(f.options.file, "utf8")).records[0].state).toBe("accepted"); throw new Error("private cause"); });
  f.updates([message(2, "work")]); await channel.pollOnce();
  expect(channel.status().error).toBe("channel-operation-failed");
  const restarted = new TelegramChannel(f.options); await restarted.pollOnce();
  expect(f.enqueue).toHaveBeenCalledTimes(2);
  expect(f.enqueue.mock.calls[0]).toEqual(f.enqueue.mock.calls[1]);
});
it("never retries uncertain sends or crash-stale sending records", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.transport.sendMessage.mockRejectedValueOnce(new Error("private token timeout"));
  f.updates([message(2, "work")]); await channel.pollOnce();
  expect(channel.status().uncertain).toBe(1);
  const state = JSON.parse(readFileSync(f.options.file, "utf8")); state.records[0].state = "sending"; writeFileSync(f.options.file, JSON.stringify(state));
  const restarted = new TelegramChannel(f.options); await restarted.pollOnce();
  expect(restarted.status().uncertain).toBe(1); expect(f.transport.sendMessage).toHaveBeenCalledTimes(2); // confirmation + uncertain reply
});
it("retains only the typed uncertain-send cause without retrying after restart", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.transport.sendMessage.mockRejectedValueOnce(new TelegramTransportError("timeout", { uncertain: true }));
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  expect(channel.status()).toMatchObject({ paired: true, uncertain: 1, deliveryError: "timeout" });
  const saved = JSON.parse(readFileSync(f.options.file, "utf8"));
  expect(saved.records[0]).toMatchObject({ state: "uncertain", deliveryError: "timeout" });
  f.updates([]);
  await channel.pollOnce();
  const restarted = new TelegramChannel(f.options); await restarted.pollOnce();
  expect(restarted.status()).toMatchObject({ uncertain: 1, deliveryError: "timeout" });
  expect(f.transport.sendMessage).toHaveBeenCalledTimes(1);
  expect(f.enqueue).not.toHaveBeenCalled();
});
it("retries definitive non-delivery only after the provider retry deadline, without replaying the run", async () => {
  const f = fixture(); let now = 0;
  const channel = new TelegramChannel({ ...f.options, now: () => now }); const challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.transport.sendMessage.mockRejectedValueOnce(new TelegramTransportError("rate-limit", { retryAfterSeconds: 12 }));
  f.updates([message(2, "work")]); await channel.pollOnce();
  expect(channel.status()).toMatchObject({ uncertain: 0, error: null, deliveryError: "rate-limit", deliveryRetryAt: 12000, nextRetryAt: 12000 });
  expect(f.enqueue).toHaveBeenCalledTimes(1); expect(f.transport.sendMessage).toHaveBeenCalledTimes(2); // confirmation + first reply attempt
  f.updates([]); await channel.pollOnce(); expect(f.transport.sendMessage).toHaveBeenCalledTimes(2);
  now = 12000; await channel.pollOnce();
  expect(f.transport.sendMessage).toHaveBeenCalledTimes(3); expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(channel.status()).toMatchObject({ uncertain: 0, error: null, deliveryError: null, deliveryRetryAt: null, nextRetryAt: null });
});
it("keeps definite rejected replies as durable non-delivery receipts without replaying after restart", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.transport.sendMessage.mockRejectedValueOnce(new TelegramTransportError("forbidden")).mockRejectedValueOnce(new TelegramTransportError("invalid-request"));
  f.updates([message(2, "first work")]); await channel.pollOnce();
  f.updates([message(2, "first work"), message(3, "second work")]); await channel.pollOnce();
  expect(channel.status()).toMatchObject({ rejected: 2, uncertain: 0, error: null, deliveryError: "invalid-request" });
  expect(f.enqueue).toHaveBeenCalledTimes(2); expect(f.transport.sendMessage).toHaveBeenCalledTimes(3); // confirmation + two rejected replies
  const restarted = new TelegramChannel(f.options); await restarted.pollOnce();
  expect(restarted.status()).toMatchObject({ rejected: 2, uncertain: 0 });
  expect(f.enqueue).toHaveBeenCalledTimes(2); expect(f.transport.sendMessage).toHaveBeenCalledTimes(3);
});
it("generation-fences a late poll rejection after stop", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options); channel.beginPairing();
  let rejectPoll!: (error: Error) => void;
  f.transport.getUpdates.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPoll = reject; }));
  const pending = channel.pollOnce(); await vi.waitFor(() => expect(rejectPoll).toBeTypeOf("function"));
  channel.stop(); rejectPoll(new TelegramTransportError("offline")); await pending;
  expect(channel.status()).toMatchObject({ error: null, nextRetryAt: null, deliveryError: null });
});
it("revoke invalidates an in-flight poll and textual approvals never enqueue", async () => {
  const f = fixture(), channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.updates([message(2, "/approve anything")]); await channel.pollOnce();
  expect(f.enqueue).not.toHaveBeenCalled(); expect(f.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Murage app") }));
  let resolve!: (updates: any[]) => void;
  f.transport.getUpdates.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = channel.pollOnce(); await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
  expect(channel.pollOnce()).toBe(pending); channel.revoke(); resolve([message(3, "work")]); await pending;
  expect(f.enqueue).not.toHaveBeenCalled(); expect(channel.status()).toMatchObject({ enabled: false, paired: false });
});
it("refuses corruption and different bot identity preserving bytes", () => {
  const f = fixture(); new TelegramChannel(f.options).beginPairing();
  expect(() => new TelegramChannel({ ...f.options, botIdentityId: "456" })).toThrow();
  writeFileSync(f.options.file, "corrupt-private-token");
  expect(() => new TelegramChannel(f.options)).toThrow("original data was preserved");
  expect(readFileSync(f.options.file, "utf8")).toBe("corrupt-private-token");
});

it("a text reply the approvals manager captures as a question answer is never enqueued as a prompt (ASK3)", async () => {
  const f = fixture();
  const question = channelApprovalFixture({ id: "card", fingerprint: "fp", summary: "Ember has a question", questions: [{ id: "q1", question: "Which name?", options: [], multiSelect: false, allowOther: true }] });
  const channel = new TelegramChannel({ ...f.options, transport: { ...f.transport, answerCallbackQuery: vi.fn(async () => {}) },
    approvals: {
      pending: () => [question],
      resolve: vi.fn(async () => true),
      answer: vi.fn(async () => ({ ok: true as const })),
    } });
  const challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  expect(channel.status().paired).toBe(true);
  // the question is published with a keyboard; the owner taps "Reply with text"
  expect(f.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ keyboard: expect.any(Array) }));
  const calls = f.transport.sendMessage.mock.calls as unknown as Array<[{ keyboard?: Array<Array<{ text: string; data: string }>> }]>;
  const write = calls.find(call => call[0].keyboard)![0].keyboard!.flat().find(item => item.text === "Reply with text")!;
  f.updates([{ update_id: 2, callback_query: { id: "cb", from: { id: 7, is_bot: false }, message: { message_id: 1, chat: { id: 7, type: "private" } }, data: write.data } }]);
  await channel.pollOnce();
  f.updates([message(3, "Call it Aurora")]); await channel.pollOnce();
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(channel.status().pending).toBe(0);
  // and an ordinary message afterwards is a prompt again
  f.updates([message(4, "now do the work")]); await channel.pollOnce();
  expect(f.enqueue).toHaveBeenCalledExactlyOnceWith({ deliveryId: "telegram:123:4", prompt: expect.stringContaining("now do the work"), senderId: "7" });
});
it("sends the run's voice notes as audio after its text reply, in order", async () => {
  const f = fixture();
  const sendAudio = vi.fn(async () => ({ chatId: "7", messageId: 2 }));
  const voiceNotes = vi.fn(() => [{ name: "Voice note from Sable.mp3", mime: "audio/mpeg", bytes: new Uint8Array([1]), text: "Hi", from: "Sable" }]);
  const channel = new TelegramChannel({ ...f.options, transport: { ...f.transport, sendAudio }, voiceNotes });
  const challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  f.updates([message(2, "send me a voice note")]); await channel.pollOnce();
  expect(f.transport.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Done" }));
  expect(voiceNotes).toHaveBeenCalledWith("run");
  expect(sendAudio).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "7", fileName: "Voice note from Sable.mp3", title: "Voice note from Sable", performer: "Sable" }));
  expect(f.transport.sendMessage.mock.invocationCallOrder.at(-1)!).toBeLessThan(sendAudio.mock.invocationCallOrder[0]!);
});

it("Cloud refuses raw sign-in codes before Telegram persistence or enqueue", async () => {
  vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  try {
    const f = fixture(), channel = new TelegramChannel(f.options), pairing = channel.beginPairing();
    f.updates([message(1, `/pair ${pairing.code}`)]); await channel.pollOnce();
    const code = "4/fixtureCodeSecret0123456789";
    f.updates([message(2, code)]); await channel.pollOnce();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(readFileSync(f.options.file, "utf8")).not.toContain(code);
    expect(f.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "That looks like a sign-in code. Paste it in the sign-in dialog, not here." }));
  } finally { vi.unstubAllEnvs(); }
});

/** A paired channel whose state file already holds these records, oldest first. */
async function channelWith(f: ReturnType<typeof fixture>, states: string[]) {
  const channel = new TelegramChannel(f.options), challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce();
  const state = JSON.parse(readFileSync(f.options.file, "utf8"));
  state.records = states.map((kind, index) => ({ updateId: 1000 + index, deliveryId: `telegram:123:${1000 + index}`, prompt: kind === "queued" ? "work" : "", state: kind, ...(kind === "queued" ? { runId: `run-${index}` } : {}) }));
  state.offset = 2000; writeFileSync(f.options.file, JSON.stringify(state));
  return new TelegramChannel(f.options);
}
const savedIds = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(f.options.file, "utf8")).records.map((record: { updateId: number }) => record.updateId) as number[];
it.each(["uncertain", "rejected"])("200 finished %s records do not stop the channel: the oldest makes room and the next message is taken", async kind => {
  const f = fixture(), channel = await channelWith(f, Array(200).fill(kind));
  f.updates([message(2000, "work"), message(2001, "more")]); await channel.pollOnce();
  expect(channel.status().error).toBeNull();
  expect(f.enqueue).toHaveBeenCalledTimes(2);
  expect(savedIds(f)).toEqual([...Array.from({ length: 198 }, (_, index) => 1002 + index), 2000, 2001]);
});
it("200 unfinished records still hold the next message back, and none of them is dropped", async () => {
  const f = fixture(); f.options.runResult = () => ({ status: "running", output: "" });
  const channel = await channelWith(f, Array(200).fill("queued"));
  f.updates([message(2000, "work")]); await channel.pollOnce();
  expect(channel.status().error).toBe("pending-limit");
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(savedIds(f)).toHaveLength(200);
});

const longReply = (paragraphs: number) => Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i + 1} ${"word ".repeat(100)}end${i + 1}.`).join("\n\n");
const sentTexts = (f: ReturnType<typeof fixture>) => (f.transport.sendMessage.mock.calls as unknown as [{ text: string }][]).map(([input]) => input.text);
it("a reply longer than one Telegram message arrives whole, in numbered messages", async () => {
  const f = fixture(), output = longReply(20);
  const channel = new TelegramChannel({ ...f.options, runResult: () => ({ status: "completed", output }) }), pairing = channel.beginPairing();
  f.updates([message(1, `/pair ${pairing.code}`)]); await channel.pollOnce();
  f.updates([message(2, "work")]); await channel.pollOnce();
  const parts = sentTexts(f).slice(1);
  expect(parts.length).toBeGreaterThan(1);
  parts.forEach((part, i) => { expect(part.length).toBeLessThanOrEqual(4096); expect(part.startsWith(`(${i + 1}/${parts.length})\n`)).toBe(true); });
  expect(parts.map(part => part.replace(/^\(\d+\/\d+\)\n/, "")).join("\n\n")).toBe(output);
  f.updates([]); await channel.pollOnce();
  expect(sentTexts(f)).toHaveLength(parts.length + 1);
  expect(channel.status()).toMatchObject({ uncertain: 0, deliveryError: null });
});
it("a long reply held up in the middle goes on from the message that failed, also after a restart", async () => {
  const f = fixture(), output = longReply(20); let now = 0;
  const options = { ...f.options, now: () => now, runResult: () => ({ status: "completed", output }) };
  const channel = new TelegramChannel(options), pairing = channel.beginPairing();
  f.updates([message(1, `/pair ${pairing.code}`)]); await channel.pollOnce();
  f.transport.sendMessage.mockResolvedValueOnce({ chatId: "7", messageId: 2 }).mockRejectedValueOnce(new TelegramTransportError("rate-limit", { retryAfterSeconds: 5 }));
  f.updates([message(2, "work")]); await channel.pollOnce();
  // What is saved keeps the shape earlier releases read: one message, at most 4,096 characters.
  expect(JSON.parse(readFileSync(f.options.file, "utf8")).records.at(-1)).toMatchObject({ state: "queued", response: expect.stringMatching(/^\(2\//) });
  now = 6000; f.updates([]);
  const restarted = new TelegramChannel(options); await restarted.pollOnce();
  const parts = sentTexts(f).slice(1), numbers = parts.map(part => /^\((\d+)\//.exec(part)?.[1]);
  const total = Number(/^\(1\/(\d+)\)/.exec(parts[0]!)![1]);
  expect(numbers).toEqual(["1", "2", ...Array.from({ length: total - 1 }, (_, i) => String(i + 2))]);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

it("sends a limit notice once when its answer is lost, and again only when it surely did not go", async () => {
  for (const uncertain of [true, false]) {
    const f = fixture(), waiting = { status: "queued", output: "", notice: "At the limit" };
    const channel = new TelegramChannel({ ...f.options, runResult: () => waiting }), challenge = channel.beginPairing();
    f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce(); f.transport.sendMessage.mockClear();
    f.transport.sendMessage.mockRejectedValueOnce(uncertain ? new Error("answer lost") : new TelegramTransportError("offline"));
    f.updates([message(2, "work")]); await channel.pollOnce(); await channel.pollOnce();
    await new TelegramChannel({ ...f.options, runResult: () => waiting }).pollOnce();
    expect(f.transport.sendMessage, `uncertain=${uncertain}`).toHaveBeenCalledTimes(uncertain ? 1 : 2);
  }
});

it("says once that a message waits for a free place, and again only for a later wait", async () => {
  const f = fixture(); let free = 0;
  const channel = new TelegramChannel({ ...f.options, runResult: () => ({ status: "running" }),
    enqueue: () => { if (!free) throw new ChannelCapacityError("full"); free--; return { id: "run" }; } });
  const challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce(); f.transport.sendMessage.mockClear();
  const told = () => (f.transport.sendMessage.mock.calls as unknown as Array<[{ text: string }]>).filter(([sent]) => sent.text.includes("earlier messages")).length;
  f.updates([message(2, "one"), message(3, "two")]); await channel.pollOnce(); await channel.pollOnce();
  expect(told()).toBe(1);
  f.updates([message(4, "three")]); free = 1; await channel.pollOnce(); await channel.pollOnce();
  expect(told()).toBe(1);
  free = 2; await channel.pollOnce();
  free = 0; f.updates([message(5, "four")]); await channel.pollOnce(); await channel.pollOnce();
  expect(told()).toBe(2);
});

it("waits out a rate limit before it sends the waiting line again, and gives up on a refusal", async () => {
  for (const code of ["rate-limit", "forbidden"] as const) {
    const f = fixture(); let now = 1000;
    const channel = new TelegramChannel({ ...f.options, now: () => now, enqueue: () => { throw new ChannelCapacityError("full"); } });
    const challenge = channel.beginPairing();
    f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce(); f.transport.sendMessage.mockClear();
    f.transport.sendMessage.mockRejectedValueOnce(new TelegramTransportError(code, { retryAfterSeconds: 20 }));
    f.updates([message(2, "one")]); await channel.pollOnce(); await channel.pollOnce();
    expect(f.transport.sendMessage, code).toHaveBeenCalledTimes(1);
    now += 20_000; await channel.pollOnce(); await channel.pollOnce();
    expect(f.transport.sendMessage, code).toHaveBeenCalledTimes(code === "rate-limit" ? 2 : 1);
  }
});

it("a message that was told it waits still gets its own limit notice later", async () => {
  const f = fixture(); let free = false;
  const channel = new TelegramChannel({ ...f.options, runResult: () => ({ status: "queued", notice: "At the limit" }),
    enqueue: () => { if (!free) throw new ChannelCapacityError("full"); return { id: "run" }; } });
  const challenge = channel.beginPairing();
  f.updates([message(1, `/pair ${challenge.code}`)]); await channel.pollOnce(); f.transport.sendMessage.mockClear();
  f.updates([message(2, "one")]); await channel.pollOnce();
  free = true; await channel.pollOnce();
  const texts = (f.transport.sendMessage.mock.calls as unknown as Array<[{ text: string }]>).map(([sent]) => sent.text);
  expect(texts).toEqual([expect.stringContaining("earlier messages"), "At the limit"]);
});
