// The composer's "failed" list (retries of undrafted sends) lived only in
// memory, so a reload (or iOS killing a backgrounded WebView) lost the
// message outright. U36: a drafted send's words never leave its box, so
// only the retry list's own items are kept here.
import { afterEach, expect, it, vi } from "vitest";

const storage = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
};
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

const account = "one@example.invalid";
const load = async () => { vi.resetModules(); return import("./drafts"); };

it("keeps a failed send across a reload, and forgets it for good once dismissed", async () => {
  vi.stubGlobal("localStorage", storage());
  const first = await load();
  const id = "persist-outbox";
  // an undrafted retry (the composer's retry list) that failed again
  await first.withDraftLock(() => first.keepFailedWords({ account, at: 1, sendId: "send-1", text: "Hello", keep: { draftId: id, text: "Hello" }, threadId: "thread-A" }));

  const second = await load();
  const [kept] = second.failedComposerSends(id, account);
  expect(kept).toMatchObject({ sendId: "send-1", text: "Hello", requestText: "Hello", threadId: "thread-A" });
  await second.forgetFailedComposerSend(id, kept!.id, account);

  expect((await load()).failedComposerSends(id, account)).toEqual([]);
});

it("drops tampered entries and keeps the valid ones", async () => {
  vi.stubGlobal("localStorage", storage({
    "murage-draft-failed-sends": JSON.stringify({
      d: [
        { account, id: "a", sendId: "s", text: "ok", requestText: "ok", threadId: "t" },
        { account, id: "b", sendId: 7, text: "bad", requestText: "bad", threadId: "t" },
        { account, id: "c", sendId: "s2", text: "mode", requestText: "mode", threadId: "t", channelMode: "shout" },
        "not an object",
      ],
    }),
  }));
  const drafts = await load();
  expect(drafts.failedComposerSends("d", account).map((send) => send.id)).toEqual(["a"]);
});

it("keeps every stored line per conversation, newest last", async () => {
  vi.stubGlobal("localStorage", storage());
  const drafts = await load();
  const legacy = drafts as typeof drafts & { rememberFailedComposerSend?: (id: string, send: {
    sendId: string; text: string; requestText: string; threadId: string;
  }) => void };
  for (let i = 0; i < 25; i += 1) {
    const send = { sendId: `s${i}`, text: `m${i}`, threadId: "t" };
    if (legacy.rememberFailedComposerSend) legacy.rememberFailedComposerSend("cap", { ...send, requestText: send.text });
    else await drafts.withDraftLock(() => drafts.keepFailedWords({ ...send, account, at: i, keep: { draftId: "cap", text: send.text } }));
  }
  const reloaded = await load();
  const kept = reloaded.failedComposerSends("cap", account);
  expect(kept).toHaveLength(25);
  expect(kept.at(-1)?.sendId).toBe("s24");
});

it("still works in memory when storage is refused", async () => {
  vi.stubGlobal("localStorage", { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } });
  const drafts = await load();
  await drafts.withDraftLock(() => drafts.keepFailedWords({ account, at: 1, sendId: "s", text: "t", keep: { draftId: "denied", text: "t" }, threadId: "th" }));
  expect(drafts.failedComposerSends("denied", account)).toHaveLength(1);
});
