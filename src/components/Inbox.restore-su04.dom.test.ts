// @vitest-environment jsdom
// SU04: Needs you "Connections to restore" had no dismiss and no door to the connection. The row must carry Connected apps
// (opens the apps panel) and Got it (POST /api/inbox/state {id:"connection:restore",cleared:true}; the server keeps it away
// until a newer failing run, witnessed in server/inbox-restore-su04.http.test.ts) and leave the list when Got it is pressed.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inbox } from "./Inbox";

const mocks = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), cleared: false, newerFailure: false }));
vi.mock("@/state/store", () => ({ api: mocks.api, useStoreIfAny: () => ({ state: { instances: [], bots: [] }, dispatch: mocks.dispatch }) }));

const restore = { id: "connection:restore", routines: ["Mail digest"], routineKeys: ["routine:r1"], bots: ["Mail bot"], since: 1, detail: "A connection Mail digest depends on is no longer authorized.", link: { threadId: "t1", messageId: "m1" } };
const page = () => ({ items: [], total: 0, unread: 0, decisions: 0, questions: 0, page: 0, pageSize: 25, ...(mocks.cleared && !mocks.newerFailure ? {} : { restore: [restore] }) });
let root: Root, host: HTMLDivElement;
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const row = () => document.querySelector<HTMLElement>('ul[aria-label="Connections to restore"] li');
const button = (label: string) => [...(row()?.querySelectorAll("button") ?? [])].find(b => b.textContent === label);

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.cleared = false; mocks.newerFailure = false; mocks.dispatch.mockReset(); mocks.api.mockReset();
  mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/inbox/state" && init?.method === "POST") { mocks.cleared = true; return { ok: true }; }
    return page();
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("SU04 Connections to restore row", () => {
  it("Connected apps opens the apps panel", async () => {
    expect(row()?.textContent).toContain("Mail digest");
    const apps = button("Connected apps");
    expect(apps, "SU04 the row has a door to the connection").toBeDefined();
    await act(async () => apps!.click());
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: true, surface: "apps" });
  });
  it("Got it asks the server to put the row away and the row leaves", async () => {
    const gotIt = button("Got it");
    expect(gotIt, "SU04 the row has Got it").toBeDefined();
    await act(async () => gotIt!.click());
    await settle();
    const posts = mocks.api.mock.calls.filter(([path, init]) => path === "/api/inbox/state" && (init as RequestInit | undefined)?.method === "POST");
    expect(posts.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toEqual([{ id: "connection:restore", cleared: true }]);
    expect(row()).toBeNull();
  });
  it("after Got it, a newer failing run shows the row again while the Inbox stays open (guard: Got it must not hide it client-side)", async () => {
    // The server answers the refetch after Got it with the row again (a run failed after the Got it time).
    // A build without Got it never hides the row, so this case passes there; Got it itself is the case above.
    mocks.newerFailure = true;
    await act(async () => button("Got it")?.click());
    await settle();
    expect(row()?.textContent, "SU04 the open Inbox does not keep hiding a newer ask").toContain("Mail digest");
  });
});
