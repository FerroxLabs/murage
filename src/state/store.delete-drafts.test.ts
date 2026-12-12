// Linux re-test 3 (2026-09-27): after a conversation was deleted, its unsent
// composer draft was still in the renderer's localStorage. Deleting a
// conversation, a bot or a channel now removes its drafts at once. This
// drives the REAL wrapped dispatch out of StoreProvider (the harness from
// store.test.ts "answerCard routing") and reads localStorage straight after.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreProvider, initialState, useStore, type Action, type Group } from "./store";
import { draftBelongsTo, readComposerDraft, setComposerDraftText } from "@/lib/drafts";
import { PROJECT_TAB_KEY, resetProjectTabsForTest } from "@/lib/project-tab";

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
  for (const id of all) store.setItem(`murage-draft:${id}`, JSON.stringify({ v: 3, n: 0, text: `secret record for ${id}`, att: [], mode: "goal", pin: { s: `send-${id}`, fp: "x", at: 1 } }));
}

const records = (store: ReturnType<typeof storage>) => [...store.values.keys()].filter((key) => key.startsWith("murage-draft:")).map((key) => key.slice("murage-draft:".length));

function remaining(store: ReturnType<typeof storage>): Record<string, string[]> {
  return Object.fromEntries(DRAFT_KEYS.map((key) => [key, Object.keys(JSON.parse(store.getItem(key) ?? "{}"))]));
}

afterEach(() => { vi.unstubAllGlobals(); });

async function dispatchWith(action: Action, groups: Group[] = [], answer?: { status: number }) {
  const store = storage();
  seed(store);
  store.setItem(PROJECT_TAB_KEY, JSON.stringify({ studio: "files", other: "memory" }));
  resetProjectTabsForTest();
  vi.stubGlobal("localStorage", store);
  vi.stubGlobal("fetch", (() => Promise.resolve(new Response(answer && answer.status !== 200 ? JSON.stringify({ error: "refused" }) : "{}", { status: answer?.status ?? 200, headers: { "content-type": "application/json" } }))) as typeof fetch);
  initialState.groups.push(...groups);
  try {
    let dispatch: ((action: Action) => void) | null = null;
    const Probe = () => { dispatch = useStore().dispatch; return null; };
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Probe)));
    dispatch!(action);
    // Read synchronously: the drafts are gone before the server answers. A room is forgotten once the server answers.
    if (answer) for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    return { store, left: remaining(store) };
  } finally {
    initialState.groups.length = 0;
  }
}

const allKeysHold = (left: Record<string, string[]>, expected: string[], store?: ReturnType<typeof storage>) => {
  for (const key of DRAFT_KEYS) expect(left[key].sort(), key).toEqual([...expected].sort());
  if (store) expect(records(store).sort(), "records").toEqual([...expected].sort());
};

describe("deleting removes drafts from browser storage at once", () => {
  it("a deleted conversation's draft, and only that one", async () => {
    const { store, left } = await dispatchWith({ type: "deleteTask", botId: "ember", threadId: "thread-gone" });
    allKeysHold(left, Object.values(ids).filter((id) => id !== ids.deletedThread), store);
    expect(store.getItem(DRAFTS)).not.toContain("secret draft for bot:ember:thread-gone");
    expect(store.getItem(`murage-draft:${ids.deletedThread}`)).toBeNull();
    // A composer still mounted for a moment cannot write it back (F16).
    expect(setComposerDraftText(ids.deletedThread, "typed after delete")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getItem(`murage-draft:${ids.deletedThread}`)).toBeNull();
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
      expect({ drafts: left["murage-drafts"].sort(), records: records(store).sort(), tabs: tabs(store) }, `drafts and tab after ${row.status}`).toEqual({ drafts: [...row.drafts].sort(), records: [...row.drafts].sort(), tabs: row.tabs });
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
