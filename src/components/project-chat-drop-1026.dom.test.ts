// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// D8 (design r4 6.5) "a folder dropped on the chat": in a project room it is added as a source where it is, through the
// same PUT /project/work-roots as Sources, and named on the message being written; nothing is sent until Send.
// The REAL Composer is mounted and the drop is a window drop event, as the desktop app delivers it; the only stubs are
// the store and the network (the route itself is witnessed on a booted server in server/project-sources-api.test.ts).
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { setDraftSubject } from "../lib/drafts";
import { initialState, type Bot, type Group } from "../state/store";
import { answerClock, tagAnswer } from "../state/answer-tag";
import { readComposerDraft } from "../lib/drafts";
import { Composer } from "./Composer";
import { ChannelDetailsPanel } from "./ChannelDetailsPanel";

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  api: vi.fn(async (_path: string, _init?: { method?: string; body?: string }): Promise<unknown> => ({})),
}));
vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));
vi.mock("../state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin", label: "Desktop" } } }),
}));
// the details panel's dialog shell only (as in project-sources-1026.dom.test.ts); its Files and Sources zones are real
vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/focus-trap", async (original) => ({ ...(await original<typeof import("@/lib/focus-trap")>()), useFocusTrap: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

const member = { id: "b1", name: "Fixture", threadId: "th-b1", busy: false, messages: [], tasks: [], modelSelection: { instanceId: "inst1" } } as unknown as Bot;
let seq = 0;
const room = (patch: Record<string, unknown>) => ({ id: `g${++seq}`, name: "Book", threadId: `th-g${seq}`, messages: [], memberIds: ["b1"], bulletin: "", cwd: "/w/Book",
  defaultResponder: { kind: "everyone" }, ...patch }) as unknown as Group;
const rootPuts = () => fixture.api.mock.calls.filter(([path, init]) => String(path).endsWith("/project/work-roots") && init?.method === "PUT")
  .map(([, init]) => JSON.parse(init!.body!) as { roots: Array<{ path: string }> });
// a room's message goes out as "sendGroup" (Composer.tsx send), a one-to-one chat's as "send"
const sends = () => fixture.dispatch.mock.calls.map(([a]) => a as { type: string; text?: string }).filter((a) => a.type === "send" || a.type === "sendGroup");
// what the draft holds (lib/drafts), chips named by what the bot would get: a paste chip's text, a file's path
const draftOf = (group: Group) => readComposerDraft(`group:${group.id}:${group.threadId}`).att.map((a) => a.kind === "paste" ? a.text : `${a.kind}:${(a as { path?: string }).path}`);
const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
async function typeAndEnter(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
  press("Enter", textarea());
  await settle();
}
const ticks = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
// A send goes out only once the draft's save is verified (lib/drafts beginDraftSend, DRAFT_VERIFY_WINDOW_MS): wait up to 1 s for it.
const sendWindow = async () => { for (let i = 0; i < 40 && !sends().length; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); }); };
// The work-roots PUT waits until release(): the folder is still being added.
function holdRootsPut() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const answer = fixture.api.getMockImplementation()!;
  fixture.api.mockImplementation(async (path, init) => {
    if (String(path).endsWith("/project/work-roots") && init?.method === "PUT") await held;
    return answer(path, init);
  });
  return async () => { await act(async () => { release(); }); await ticks(); };
}

// A folder as the desktop app hands it over: a directory entry whose File has a real path (getPathForFile).
async function dropFolder(name: string, path: string, target: EventTarget = document.body) {
  const file = new File([], name);
  Object.defineProperty(window, "muragebox", { configurable: true, value: { getPathForFile: (f: File) => (f.name === name ? path : "") } });
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file],
    items: [{ kind: "file", webkitGetAsEntry: () => ({ isFile: false, isDirectory: true, name }), getAsFile: () => file }] } });
  target.dispatchEvent(event);
  await settle();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  await settle();
}

// A plain file as the desktop app hands it over: a file entry whose File has a real path.
async function dropFile(name: string, path: string, target: EventTarget) {
  const file = new File(["x"], name);
  Object.defineProperty(window, "muragebox", { configurable: true, value: { getPathForFile: (f: File) => (f.name === name ? path : "") } });
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file],
    items: [{ kind: "file", webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name, file: (done: (f: File) => void) => done(file) }), getAsFile: () => file }] } });
  target.dispatchEvent(event);
  await ticks();
}
const filePuts = () => fixture.api.mock.calls.filter(([path, init]) => String(path).includes("/project/files?path=") && init?.method === "PUT").map(([path]) => new URL(String(path), "http://x").searchParams.get("path")!);
// The chat and the details panel mounted together, as the room page shows them.
async function startWithPanel(group: Group) {
  start(group);
  mount(h(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null }, initialSection: "files" }));
  await ticks();
}

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Element.prototype.scrollIntoView ??= () => {};
  (globalThis as { CSS?: { escape(value: string): string } }).CSS ??= { escape: (value: string) => value };
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.api.mockReset().mockImplementation(async (path, init) => {
    const answer = String(path).endsWith("/project/sources") && !init?.method ? { sources: [{ id: "saves-here", name: "Book", path: "/w/Book", savesHere: true }] }
      : String(path).endsWith("/project") && !init?.method ? { settings: { revision: 4, workRoots: [{ path: "/w/Research", label: "Research", dev: "1", ino: "2", addedAt: 1 }], workProfile: "auto-in-roots" } } : {};
    tagAnswer(answer, answerClock.now());
    return answer;
  });
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })));
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "muragebox");
  document.body.replaceChildren();
  localStorage.clear();
});

function start(group: Group) {
  setDraftSubject("owner");
  fixture.state = { ...initialState, config: { profile: { subject: "owner" } }, instances: [], bots: [member], groups: [group], selectedGroupId: group.id };
  mount(h(Composer, { key: group.threadId, group, members: [member] }));
}

it("U13 a folder dropped on a project's chat is added as a source where it is and named on the draft; nothing is sent", async () => {
  const group = room({ channelProject: { kind: "project" } });
  start(group);
  await dropFolder("Refs", "/w/Refs");
  // the same work-roots write as Sources: the stored roots kept as {path,label}, the dropped folder appended by its real path
  expect(rootPuts()).toEqual([{ expectedRevision: 4, roots: [{ path: "/w/Research", label: "Research" }, { path: "/w/Refs" }] }]);
  expect(document.body.textContent).toContain("📁 Refs · added as a source");
  await sendWindow();
  expect(sends()).toEqual([]);
  // the folder's chip is the draft's only attachment: its File is kept out of the attach intake (no "file:/w/Refs")
  expect(draftOf(group)).toEqual(["📁 Refs · added as a source"]);
});

it("G13 outside a project a dropped folder adds no source (the chat's drop is unchanged)", async () => {
  const group = room({});
  start(group);
  await dropFolder("Refs", "/w/Refs");
  expect(rootPuts()).toEqual([]);
  expect(document.body.textContent).not.toContain("added as a source");
  // it still reaches the attach intake, as before projects: attached by its path
  expect(draftOf(group)).toEqual(["file:/w/Refs"]);
});

it("U15 Enter while the dropped folder is still being added is held: the message never goes out without the folder's chip", async () => {
  const release = holdRootsPut();
  const group = room({ channelProject: { kind: "project" } });
  start(group);
  await dropFolder("Refs", "/w/Refs");
  await typeAndEnter("Use these");
  await sendWindow();
  expect([rootPuts().length, sends()]).toEqual([1, []]);
  await release();
  press("Enter", textarea());
  await sendWindow();
  expect(sends().map((a) => a.text?.includes("📁 Refs · added as a source"))).toEqual([true]);
});

it("U16 a folder still being added when the owner leaves the chat is still named on that chat's draft, as a finished upload is", async () => {
  const release = holdRootsPut();
  const group = room({ channelProject: { kind: "project" } });
  start(group);
  await dropFolder("Refs", "/w/Refs");
  cleanup();
  await release();
  expect([rootPuts().length, draftOf(group)]).toEqual([1, ["📁 Refs · added as a source"]]);
});

it("G14 a browser gives a dropped folder no path: nothing is added as a source and the drop goes to the attach intake as before", async () => {
  const group = room({ channelProject: { kind: "project" } });
  start(group);
  await dropFolder("Refs", "");
  // the attach intake's own browser answer, as before projects: the item has no path on disk
  expect([rootPuts(), document.body.textContent?.includes("added as a source"), document.body.textContent?.includes("that file has no path on disk")]).toEqual([[], false, true]);
});

it("U14c a folder dropped on the details panel's Sources zone is added once, by Sources: the mounted chat skips the zone's drop", async () => {
  const group = room({ channelProject: { kind: "project" } });
  await startWithPanel(group);
  const zone = document.querySelector('[data-drop="sources"]');
  await dropFolder("Refs", "/w/Refs", zone ?? document.body);
  await ticks();
  expect([Boolean(zone), rootPuts().length, draftOf(group)]).toEqual([true, 1, []]);
});

it("U14d a file dropped on the details panel's Files zone in a project is copied in once, by Files: the mounted chat does not also attach it", async () => {
  const group = room({ channelProject: { kind: "project" } });
  await startWithPanel(group);
  const zone = document.querySelector('[data-drop="files"]');
  await dropFile("a.md", "/w/a.md", zone ?? document.body);
  expect([Boolean(zone), filePuts(), draftOf(group)]).toEqual([true, ["a.md"], []]);
});

it("G15 outside a project the details panel's Files box takes no drop, so a file dropped on it is attached by the chat as before", async () => {
  const group = room({});
  await startWithPanel(group);
  const zone = [...document.querySelectorAll("span")].find((label) => label.textContent?.endsWith("'s folder"))?.parentElement;   // the Files box, found the same way before and after projects
  await dropFile("a.md", "/w/a.md", zone ?? document.body);
  expect([Boolean(zone), filePuts(), draftOf(group)]).toEqual([true, [], ["file:/w/a.md"]]);
});
