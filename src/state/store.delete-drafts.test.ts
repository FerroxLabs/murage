// Linux re-test 3 (2026-09-27): after a conversation was deleted, its unsent
// composer draft was still in the renderer's localStorage. Drive the real
// dispatch and check storage both before and after the DELETE answer.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, initialState, useStore, type Action, type Group } from "./store";
import { setDraftSubject, draftBelongsTo, readComposerDraft, setComposerDraftText, withDraftLock } from "@/lib/drafts";
import { PROJECT_TAB_KEY, resetProjectTabsForTest } from "@/lib/project-tab";
import { fakeIndexedDb } from "@/testing/fake-indexed-db";
import { createIndexedDbDraftBackend, createMarkdownDraftStore } from "@/lib/markdown-drafts";
import type { FileRevision } from "../../shared/workspace-files";

const DRAFTS = "murage-drafts";
const DRAFT_KEYS = ["murage-drafts", "murage-draft-attachments", "murage-draft-send-ids", "murage-draft-channel-modes", "murage-draft-failed-sends"];

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

const ids = {
  deletedThread: "bot:ember:thread-gone",
  otherThread: "bot:ember:thread-kept",
  legacyBot: "bot:bramble",
  botThread: "bot:bramble:thread-b1",
  channelThread: "group:studio:thread-c1",
  channelTask: "group:studio:thread-c2",
  otherChannel: "group:other:thread-o1",
};

function seed(store: ReturnType<typeof storage>) {
  const all = Object.values(ids);
  const each = (value: (id: string) => unknown) => JSON.stringify(Object.fromEntries(all.map((id) => [id, value(id)])));
  store.setItem(DRAFTS, each((id) => `secret draft for ${id}`));
  store.setItem("murage-draft-attachments", each(() => [{ kind: "paste", id: "p", name: "note.txt", text: "attached secret" }]));
  store.setItem("murage-draft-send-ids", each((id) => `send-${id}`));
  store.setItem("murage-draft-channel-modes", each(() => "goal"));
  store.setItem("murage-draft-failed-sends", each((id) => [{ id: "f", sendId: "s", text: `failed ${id}`, requestText: "x", threadId: "t" }]));
  // U36: each draft's record (words, attachments, mode, reply, pin, journal)
  for (const id of all) store.setItem(`murage-dr2:owner:${id}`, JSON.stringify({ v: 3, n: 0, text: `secret record for ${id}`, att: [], mode: "goal", pin: { s: `send-${id}`, fp: "x", at: 1 } }));
}

const records = (store: ReturnType<typeof storage>) => [...store.values.keys()].filter((key) => key.startsWith("murage-dr2:owner:")).map((key) => key.slice("murage-dr2:owner:".length));

function remaining(store: ReturnType<typeof storage>): Record<string, string[]> {
  return Object.fromEntries(DRAFT_KEYS.map((key) => [key, Object.keys(JSON.parse(store.getItem(key) ?? "{}"))]));
}

afterEach(() => { vi.unstubAllGlobals(); });

async function dispatchWith(action: Action, groups: Group[] = [], answer = { status: 200 }) {
  const store = storage();
  seed(store);
  setDraftSubject("owner");
  // A busy drafts lock must not delay local deletion.
  vi.stubGlobal("navigator", { locks: { request: (_name: string, run: () => void) => Promise.resolve().then(run) } });
  store.setItem(PROJECT_TAB_KEY, JSON.stringify({ studio: "files", other: "memory" }));
  resetProjectTabsForTest();
  vi.stubGlobal("localStorage", store);
  let respond!: (answer: Response) => void;
  const deletion = new Promise<Response>(resolve => { respond = resolve; });
  vi.stubGlobal("fetch", async (_url: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "DELETE" ? deletion : Response.json({}));
  initialState.groups.push(...groups);
  try {
    let dispatch: ((action: Action) => void) | null = null;
    const Probe = () => { dispatch = useStore().dispatch; return null; };
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Probe)));
    const before = [...store.values];
    dispatch!(action);
    await withDraftLock(() => {});
    expect([...store.values]).toEqual(before);
    respond(Response.json(answer.status === 200 ? { ok: true } : { error: "refused" }, answer));
    await new Promise(resolve => setTimeout(resolve, 0));
    await withDraftLock(() => {});
    return { store, left: remaining(store) };
  } finally {
    initialState.groups.length = 0;
  }
}

const allKeysHold = (left: Record<string, string[]>, expected: string[], store?: ReturnType<typeof storage>) => {
  for (const key of DRAFT_KEYS) expect(left[key].sort(), key).toEqual((key === "murage-draft-failed-sends" ? [...expected] : Object.values(ids)).sort());
  if (store) expect(records(store).sort(), "records").toEqual([...expected].sort());
};

describe("confirmed deletion removes drafts from browser storage", () => {
  it("a deleted conversation's draft, and only that one", async () => {
    const { store, left } = await dispatchWith({ type: "deleteTask", botId: "ember", threadId: "thread-gone" });
    allKeysHold(left, Object.values(ids).filter((id) => id !== ids.deletedThread), store);
    expect(store.getItem(DRAFTS)).toContain("secret draft for bot:ember:thread-gone");
    expect(store.getItem(`murage-dr2:owner:${ids.deletedThread}`)).toBeNull();
    // A composer still mounted for a moment cannot write it back (F16).
    expect(setComposerDraftText(ids.deletedThread, "typed after delete")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getItem(`murage-dr2:owner:${ids.deletedThread}`)).toBeNull();
    expect(readComposerDraft(ids.deletedThread).text).toBe("");
  });

  it("a deleted channel conversation", async () => {
    const { left, store } = await dispatchWith({ type: "deleteGroupTask", groupId: "studio", threadId: "thread-c2" });
    allKeysHold(left, Object.values(ids).filter((id) => id !== ids.channelTask), store);
  });

  it("a deleted bot: every conversation, and its older single draft", async () => {
    const { left, store } = await dispatchWith({ type: "deleteBot", source: "local", attempt: "test-attempt", botId: "bramble" });
    allKeysHold(left, Object.values(ids).filter((id) => id !== ids.legacyBot && id !== ids.botThread), store);
  });

  it("a deleted channel: every conversation in it, once the server has deleted it", async () => {
    const { left, store } = await dispatchWith({ type: "deleteGroup", groupId: "studio" }, [studio()], { status: 200 });
    allKeysHold(left, Object.values(ids).filter((id) => id !== ids.channelThread && id !== ids.channelTask), store);
  });
});

const studio = () => ({ id: "studio", name: "studio", threadId: "thread-c1", memberIds: [], messages: [], tasks: [{ threadId: "thread-c2", title: "t", createdAt: 1 }] } as unknown as Group);
const tabs = (store: ReturnType<typeof storage>) => Object.keys(JSON.parse(store.getItem(PROJECT_TAB_KEY) ?? "{}")).sort();

// MAIN :19890: a channel's drafts and its remembered project tab are forgotten only when the room is gone (the DELETE
// succeeded, or answered 404 because it was already gone). A refused delete (409) keeps the room, so it keeps them too.
describe("WD a channel delete forgets its drafts only once the room is gone", () => {
  const kept = Object.values(ids), cleared = kept.filter((id) => id !== ids.channelThread && id !== ids.channelTask);
  for (const row of [
    { status: 409, drafts: kept, tabs: ["other", "studio"] },
    { status: 200, drafts: cleared, tabs: ["other"] },
    { status: 404, drafts: cleared, tabs: ["other"] },
  ]) {
    it(`DELETE answers ${row.status}`, async () => {
      const { left, store } = await dispatchWith({ type: "deleteGroup", groupId: "studio" }, [studio()], { status: row.status });
      expect({ drafts: left["murage-drafts"].sort(), records: records(store).sort(), tabs: tabs(store) }, `drafts and tab after ${row.status}`).toEqual({ drafts: [...kept].sort(), records: [...row.drafts].sort(), tabs: row.tabs });
    });
  }
});

describe("draftBelongsTo", () => {
  it("never matches another bot, channel or conversation by prefix", () => {
    expect(draftBelongsTo("bot:ember2:t1", { botId: "ember" })).toBe(false);
    expect(draftBelongsTo("group:studio2:t1", { groupId: "studio" })).toBe(false);
    expect(draftBelongsTo("bot:ember:thread-10", { threadId: "thread-1" })).toBe(false);
    expect(draftBelongsTo("bot:thread-1", { threadId: "thread-1" })).toBe(false);
    expect(draftBelongsTo("group:studio:thread-1", { threadId: "thread-1" })).toBe(true);
  });
});

const browser = fakeIndexedDb();
it.each([
  { action: { type: "deleteTask", botId: "ember", threadId: "thread-gone" }, threadId: "thread-gone", botId: "ember" },
  { action: { type: "deleteGroupTask", groupId: "studio", threadId: "thread-c3" }, threadId: "thread-c3", botId: "ember" },
  { action: { type: "deleteBot", source: "local", attempt: "test-attempt", botId: "bramble" }, threadId: "thread-b1", botId: "bramble" },
  { action: { type: "deleteGroup", groupId: "studio" }, threadId: "thread-c2", botId: "ember" },
] as const)("UI-08 $action.type prevents another pane storing a new file under the deleted owner", async ({ action, threadId, botId }) => {
  vi.stubGlobal("indexedDB", browser.factory);
  const connect = () => createMarkdownDraftStore(createIndexedDbDraftBackend(), { maxCount: 1 });
  const held = connect();
  const id = { scope: { botId, threadId }, relativePath: "before.md" };
  const draft = { draftRevision: 1, baseRevision: "rev-1" as FileRevision, content: "unsaved" };
  expect((await held.preserve(id, draft)).ok).toBe(true);
  await dispatchWith(action, [studio()]);
  await expect.poll(() => held.load(id)).toEqual({ ok: true, record: null });
  const late = await held.preserve({ ...id, relativePath: "after.md" }, draft);
  const neighbor = { scope: { botId: "ember", threadId: "thread-kept" }, relativePath: "kept.md" };
  const kept = await held.preserve(neighbor, draft);
  const reloaded = await connect().list();
  await held.clear({ ...id, relativePath: "after.md" });
  await held.clear(neighbor);
  expect([late.ok, kept.ok, reloaded]).toEqual([false, true, { ok: true, records: [expect.objectContaining(neighbor.scope)], bytes: 7 }]);
});
