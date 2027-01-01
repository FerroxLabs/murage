// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F9 (design files-drop-1), mounted: the box, a drop on the panel, the rows, the question, "Ask Sable about these", and
// the folder that shows a new file by itself. Real pane and queue; the server's answers and XMLHttpRequest are fixtures.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEntry, WorkspaceScopeRef } from "../../../shared/workspace-files";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { setLocale } from "@/lib/i18n";
import { fileChips } from "@/lib/files-to-chat";
import { initialWorkspacePaneState, workspacePaneReducer } from "@/lib/workspace-pane";
import { stopWorkspaceUploads, workspaceAdds } from "@/lib/workspace-adds";
import { WorkspacePaneSurface, type WorkspacePaneSurfaceProps } from "../WorkspacePane";

let clean: () => void, turn = 0, scope: WorkspaceScopeRef, disk: Map<string, number>, sent: string[], slow = 0, answer: (path: string) => { status: number; body: unknown } | null;
let uploads: string[][] = [];
let listed: string, lastRequest: Request, receipt: object | undefined, batchId: string;
const entry = (name: string, bytes = 5): WorkspaceEntry => ({ name, relativePath: name, kind: "file", state: "local", bytes, modifiedAt: Date.now(), revision: `r1.abcdefghij${bytes}` as never });

/** Only what the queue uses of it: progress, then the server's answer. */
class Request {
  upload: { onprogress?: (event: { loaded: number }) => void } = {}; onload?: () => void; onabort?: () => void; onerror?: () => void; status = 0; responseText = ""; url = ""; headers: Record<string, string> = {};
  open(method: string, url: string) { this.url = `${method} ${url}`; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.onabort?.(); }
  send(file: File) {
    lastRequest = this;
    const path = new URL(this.url.split(" ")[1]!, "http://x").searchParams.get("path")!;
    sent.push(`${this.url.split("?")[0]} ${path} ${this.headers["x-murage-surface"]} ${this.headers["x-murage-folder"]}`);
    this.upload.onprogress?.({ loaded: Math.ceil(file.size / 2) });
    const own = answer(path);
    if (own === null) return;
    const reply = own ?? { status: 201, body: { relativePath: path, bytes: file.size } };
    setTimeout(() => {
      const uploadId = new URL(this.url.split(" ")[1]!, "http://x").searchParams.get("uploadId")!;
      if (reply.status === 201) {
        disk.set(path, file.size);
        uploads.push([uploadId, path]);
      }
      this.status = reply.status;
      this.responseText = JSON.stringify({ ...reply.body as object, uploadId });
      this.onload?.();
    }, slow);
  }
}
beforeEach(() => {
  clean = installDOMHarness();
  scope = { botId: "sable", threadId: `task-${turn++}` };
  disk = new Map([["plan.md", 5]]); sent = []; slow = 0;
  answer = path => (disk.has(path) ? { status: 409, body: { code: "already-exists", error: "taken" } } : { status: 201, body: { relativePath: path, bytes: 4 } });
  vi.stubGlobal("XMLHttpRequest", Request);
  uploads = []; listed = "listed"; receipt = undefined; batchId = crypto.randomUUID();
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (!String(input).includes("/add?")) return Response.json({});
    if (init?.method === "POST") {
      if (listed === "pending") listed = "made";
      return Response.json({ batchId, folderId: listed }, { status: 201 });
    }
    const id = (init?.headers as Record<string, string>)?.["x-murage-batch"];
    if (id !== batchId || listed === "other") return Response.json({ code: "root-changed" }, { status: 409 });
    if (String(input).includes("uploadId=")) {
      const query = new URL(input, "http://x").searchParams;
      const result = receipt as { uploadId: string; relativePath: string } | undefined;
      return result && result.uploadId === query.get("uploadId") && result.relativePath === query.get("path") ? Response.json(result) : Response.json({}, { status: 404 });
    }
    return Response.json({ batchId, folderId: listed, uploads });
  }));
});
afterEach(() => { clean(); vi.unstubAllGlobals(); });

let root: Record<string, unknown>;
beforeEach(() => { root = { state: "ready", label: "Sable", managed: true, displayPath: "/home/sable" }; });
const api = async (path: string, init?: RequestInit) => {
  const expected = (init?.headers as Record<string, string>)?.["x-murage-folder"];
  if (expected && expected !== listed) throw Object.assign(new Error("changed"), { status: 409, code: "root-changed" });
  if (path.includes("/root")) return { scope, folderId: listed, ...root };
  const directory = new URL(path, "http://x").searchParams.get("directory") ?? "";
  return { folderId: listed, entries: [...disk].filter(([name]) => (directory ? name.startsWith(`${directory}/`) : !name.includes("/"))).map(([name, bytes]) => ({ ...entry(name, bytes), name: name.split("/").pop()! })), incomplete: false };
};
async function show(props: Partial<WorkspacePaneSurfaceProps> = {}) {
  const pane = workspacePaneReducer(initialWorkspacePaneState, { type: "show" });
  const element = (more: Partial<WorkspacePaneSurfaceProps> = {}) => createElement(WorkspacePaneSurface, { scope, pane, dispatch: () => {}, labelForScope: () => "Sable · this task", botName: () => "Sable", api, narrow: false, probeMs: 60_000, canAdd: true, ...props, ...more });
  const view = mount(element());
  await wait();
  return { ...view, again: async (more: Partial<WorkspacePaneSurfaceProps>) => { view.rerender(element(more)); await wait(); } };
}
const wait = async (ms = 30) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); for (let i = 0; i < 10; i++) await settle(); };
const box = (view: { container: HTMLElement }) => view.container.querySelector<HTMLElement>('[data-testid="workspace-add"]');
const button = (view: { container: HTMLElement }, name: string) => [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
async function drag(view: { container: HTMLElement }, type: string, files: File[] = [], types = ["Files"], items?: unknown[]) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { types, files, items, dropEffect: "" } });
  await act(async () => { view.container.querySelector('[role="search"], [data-testid="workspace-pane-state"], [data-testid="workspace-document"]')!.dispatchEvent(event); });
  return event;
}
const file = (name: string, size = 4) => new File([new Uint8Array(size)], name);
const adding = (view: { container: HTMLElement }) => [...view.container.querySelectorAll('[data-testid="workspace-adding"]')].map(row => row.textContent);

describe("the box", () => {
  it("says what it does in the bot's own name, and its button says where the files go", async () => {
    const view = await show();
    expect(box(view)!.textContent).toBe("Drag files hereSable can read them from its next messageUpload files");
    expect(box(view)!.getAttribute("aria-label")).toBe("Add files to Sable's folder");
    expect(button(view, "Upload files to Sable's folder")).toBeTruthy();
  });

  it("names a folder the person chose themselves by its own name, and adds there too", async () => {
    root = { state: "ready", label: "client-site", managed: false, displayPath: "/work/client-site" };
    const view = await show();
    expect(box(view)!.getAttribute("aria-label")).toBe("Add files to client-site");
    await drag(view, "drop", [file("a.txt")]);
    await wait();
    expect(sent).toEqual(["PUT /api/workspace-files/add a.txt desktop listed"]);
  });

  it("fills the place of an empty folder's list", async () => {
    disk.clear();
    const view = await show();
    expect(box(view)!.dataset.form).toBe("big");
    expect(box(view)!.textContent).toContain("Nothing here yetDrag files here or upload them. A file Sable writes into this folder shows up here as soon as it exists.");
  });

  it.each([["no-dedicated-workspace"], ["remote"], ["unavailable"]])("is not there when the folder is %s, and a drop then adds nothing", async state => {
    root = { state, label: "Sable", managed: false };
    const view = await show();
    expect(box(view)).toBeNull();
    const event = await drag(view, "dragover");
    expect(event.dataTransfer.dropEffect).toBe("none");
    await drag(view, "drop", [file("a.txt")]);
    await wait();
    expect(sent).toEqual([]);
  });
});

describe("dragging over the panel", () => {
  it("answers in the box, and puts everything back when it leaves; a dragged text gets no answer", async () => {
    const view = await show();
    await drag(view, "dragenter", [], ["text/plain"]);
    expect(box(view)!.dataset.over).toBeUndefined();
    await drag(view, "dragenter");
    expect(box(view)!.textContent).toBe("Drop to add to Sable's folderNothing that is already here is replaced.");
    expect(view.container.querySelector(".fl-target")).toBeTruthy();
    await drag(view, "dragleave");
    expect(box(view)!.dataset.over).toBeUndefined();
    expect(view.container.querySelector(".fl-target")).toBeNull();
  });

  it("the chat's own attach leaves the drop alone", async () => {
    const view = await show();
    expect(view.container.querySelector("aside")!.hasAttribute("data-file-drop-zone")).toBe(true);
  });
});

describe("files on their way in", () => {
  it("shows each with its percent, then as ordinary rows under Just added, once, and asks the bot about them", async () => {
    const usual = answer;
    answer = path => (path === "b.txt" ? null : usual(path));
    const asked: unknown[] = [];
    const view = await show({ onAskAbout: (...args) => { asked.push(args.slice(1, 3)); } });
    await drag(view, "drop", [file("a.txt"), file("b.txt"), file("c.txt")]);
    await wait();
    expect(box(view)!.textContent).toBe("Adding 3 files to Sable's folder1 added so farCancel the rest");
    expect(adding(view)).toEqual(["a.txtText · 4 BAdded", "b.txtText · 4 B · 50%", "c.txtText · 4 B · Waiting"]);
    expect(view.container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("50");
    await act(async () => { button(view, "Cancel b.txt").click(); });
    await wait();
    const rows = [...view.container.querySelectorAll("li[data-workspace-path]")].map(row => row.getAttribute("data-workspace-path"));
    expect(rows).toEqual(["a.txt", "c.txt", "plan.md"]);
    expect(view.container.textContent).toContain("Just added");
    expect([...view.container.querySelectorAll('[role="status"]')].map(item => item.textContent)).toContain("2 files added to Sable's folder.");
    await act(async () => { button(view, "Ask Sable about these").click(); });
    expect(asked).toEqual([[[{ relativePath: "a.txt", bytes: 4 }, { relativePath: "c.txt", bytes: 4 }], "Sable's folder"]]);
  });

  it("one question for the names that are taken; first focus on Cancel; Keep both leaves the old file alone", async () => {
    disk.set("report.pdf", 77);
    const view = await show();
    await drag(view, "drop", [file("plan.md"), file("new.txt"), file("report.pdf")]);
    await wait();
    const question = view.container.querySelector('[role="alertdialog"]')!;
    expect(question.querySelector("b")!.textContent).toBe("2 of your 3 files are already in this folder");
    expect(question.querySelector("p")!.textContent).toContain("plan.md and report.pdf. Keep both adds yours with a number after the name");
    expect(document.activeElement!.textContent).toBe("Cancel");
    // They are in the question; the list does not call them "not added" while it is open.
    expect(view.container.textContent).not.toContain("Not added");
    expect(adding(view)).toEqual([]);
    expect([...question.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Keep both", "Cancel"]);
    await act(async () => { button(view, "Keep both").click(); });
    await wait();
    expect(disk.get("report.pdf")).toBe(77);
    expect([...disk.keys()].sort()).toEqual(["new.txt", "plan (2).md", "plan.md", "report (2).pdf", "report.pdf"]);
  });

  it("a file that was not added says why and that nothing was left behind; Try again only where it can help", async () => {
    answer = path => (path === "a.txt" ? { status: 500, body: { code: "write-failed", error: "x" } } : { status: 403, body: { code: "private-file", error: "x" } });
    const view = await show();
    await drag(view, "drop", [file("a.txt"), file("MEMORY.md")]);
    await wait();
    expect([...view.container.querySelectorAll('[data-why]')].map(item => item.textContent)).toEqual(["Not added: Murage couldn't write into this folder. Nothing was left behind.", "Not added: this name is kept for Sable's own set-up and memory files."]);
    expect(button(view, "Try again: a.txt")).toBeTruthy();
    expect(button(view, "Try again: MEMORY.md")).toBeUndefined();
    await act(async () => { button(view, "Take off the list: MEMORY.md").click(); });
    expect(adding(view)).toHaveLength(1);
  });

  it("over 12 files, shows 12 and counts the rest", async () => {
    const view = await show();
    await drag(view, "drop", Array.from({ length: 15 }, (_, index) => file(`f${index}.txt`)));
    await wait(200);
    expect(view.container.querySelectorAll('ul[aria-label="Just added"] > li')).toHaveLength(12);
    expect(view.container.textContent).toContain("3 more");
  });

  it("the note of what was added goes when the person sends a message, and the files are then in the folder's list", async () => {
    const view = await show({ sentMark: "m1" });
    await drag(view, "drop", [file("a.txt")]);
    await wait();
    expect(view.container.textContent).toContain("Just added");
    await view.again({ sentMark: "m2" });
    expect(view.container.textContent).not.toContain("Just added");
    expect(view.container.querySelector('li[data-workspace-path="a.txt"]')).toBeTruthy();
  });

  it("goes on when the panel closes, and is there on return", async () => {
    const view = await show();
    slow = 60;
    await drag(view, "drop", [file("a.txt"), file("b.txt")]);
    view.unmount();
    expect(workspaceAdds(scope).get().busy).toBe(true);
    await wait(250);
    expect(workspaceAdds(scope).get().rows.map(row => row.state)).toEqual(["added", "added"]);
    expect((await show()).container.textContent).toContain("Just added");
  });
});

it("a file the bot writes shows up by itself", async () => {
  const view = await show({ probeMs: 20 });
  disk.set("from-the-bot.html", 9);
  await wait(80);
  expect(view.container.querySelector('li[data-workspace-path="from-the-bot.html"]')).toBeTruthy();
});

describe("Ask Sable about these", () => {
  const files = (count: number) => Array.from({ length: count }, (_, index) => ({ relativePath: `in/f${index}.txt`, bytes: 4 }));
  it("up to four files are a chip each; more are one chip that still names every file for the bot", () => {
    expect(fileChips({ displayPath: "/home/sable" }, files(2), "in").map(chip => chip.kind === "file" && [chip.name, chip.path])).toEqual([["f0.txt", "/home/sable/in/f0.txt"], ["f1.txt", "/home/sable/in/f1.txt"]]);
    const [one, ...more] = fileChips({ displayPath: "C:\\work\\sable\\" }, files(6), "in");
    expect(more).toEqual([]);
    expect(one!.kind === "paste" && one.text.split("\n")).toEqual(["6 files in in", ...files(6).map((_, index) => `C:\\work\\sable\\in\\f${index}.txt`)]);
  });
});

// Who may use it (design section 6): the box is drawn only where the list is. The server's own answer to each caller is tested in
// server/workspace-files-add.test.ts and server/workspace-files-add-cloud.test.ts.
vi.mock("@/state/store", () => ({
  api: async () => ({}),
  useStore: () => ({ state: { bots: [{ id: "sable", name: "Sable", threadId: "caller", tasks: [] }], groups: [], config: {}, workspacePane: { open: true, section: "files", tabs: [], activeTabId: null, compact: false, width: 440, closeRequest: null, expanded: false, compactView: "workspace" } }, dispatch: () => {} }),
}));
vi.mock("@/lib/use-ensure-task", () => ({ useEnsureTask: () => {} }));
it.each([["the computer", "desktop", true, true], ["a Cloud owner's paired phone or remembered browser", "desktop", false, true], ["a chat-only Cloud browser", "remote", false, false], ["a companion or a guest", "remote", false, false]])("%s: box shown = its rows shown", async (_caller, surface, computer, shown) => {
  vi.resetModules();
  vi.stubGlobal("fetch", vi.fn(async (input: string) => Response.json(String(input).startsWith("/api/config") ? { surface, computer } : await api(String(input)))));
  const { WorkspacePane } = await import("../WorkspacePane");
  const view = mount(createElement(WorkspacePane, { bot: { id: "sable", threadId: "caller" } as never }));
  await wait(200);
  expect(Boolean(box(view))).toBe(shown);
  expect(view.container.querySelectorAll("li[data-workspace-path]").length > 0).toBe(shown);
});

it("switching chat ends the queued drop and names what stopped", async () => {
  const view = await show();
  answer = () => null;
  await drag(view, "drop", [file("first.txt"), file("next.txt")]);
  await wait();
  expect(workspaceAdds(scope).get().busy).toBe(true);
  await view.again({ scope: { botId: "other", threadId: "elsewhere" } });
  expect(workspaceAdds(scope).get().busy).toBe(false);
  expect(sent).toEqual(["PUT /api/workspace-files/add first.txt desktop listed"]);
  expect(view.container.textContent).toContain("next.txt");
});

it("a changed folder stops the batch at the first refusal", async () => {
  const view = await show();
  answer = () => ({ status: 409, body: { code: "root-changed" } });
  await drag(view, "drop", [file("first.txt"), file("next.txt")]);
  await wait();
  expect(sent).toEqual(["PUT /api/workspace-files/add first.txt desktop listed"]);
  expect(view.container.textContent).toContain("next.txt");
});

it("a chat change also stops a batch after closing Files", async () => {
  const view = await show();
  answer = () => null;
  await drag(view, "drop", [file("first.txt"), file("next.txt")]);
  await wait();
  view.unmount();
  expect(stopWorkspaceUploads()).toEqual(["first.txt", "next.txt"]);
  await wait();
  expect(sent).toEqual(["PUT /api/workspace-files/add first.txt desktop listed"]);
  expect(workspaceAdds(scope).get().busy).toBe(false);
});

it("recovers a published file when changing chat before the reply", async () => {
  const view = await show();
  answer = () => null;
  await drag(view, "drop", [file("sent.txt")]);
  await wait();
  const uploadId = new URL(lastRequest.url.split(" ")[1]!, "http://x").searchParams.get("uploadId");
  lastRequest.upload.onprogress?.({ loaded: 4 });
  disk.set("sent.txt", 4);
  receipt = { relativePath: "sent.txt", bytes: 4, uploadId };
  uploads.push([uploadId!, "sent.txt"]);
  await view.again({ scope: { botId: "other", threadId: "elsewhere" } });
  expect(view.container.textContent).not.toContain("Not added");
  await view.again({ scope });
  expect(view.container.querySelector('[aria-label="Just added"] [data-workspace-path="sent.txt"]')).toBeTruthy();
  expect(sent).toHaveLength(1);
});

it("keeps the first chat batch through refresh, closing Files and Keep both", async () => {
  listed = "pending";
  const usual = answer;
  answer = name => { listed = "made"; return usual(name); };
  const huge = file("huge.bin");
  Object.defineProperty(huge, "size", { value: 300 * 1024 * 1024 });
  const props = { onAskAbout: () => {} }, view = await show(props);
  await drag(view, "drop", [file("yes.txt"), huge, file("plan.md")]);
  await wait();
  expect(adding(view).join(" ")).toContain("huge.bin");
  expect(button(view, "Keep both")).toBeTruthy();
  view.unmount();
  const again = await show(props);
  expect(adding(again).join(" ")).toContain("huge.bin");
  expect(again.container.textContent).toContain("Just added");
  await act(async () => button(again, "Keep both").click());
  await wait();
  expect(disk.get("plan (2).md")).toBe(4);
  expect(lastRequest.headers["x-murage-batch"]).toBe(batchId);
  expect(button(again, "Ask Sable about 2 files")).toBeTruthy();
});

it("polls through first message folder creation", async () => {
  listed = "pending";
  const view = await show({ probeMs: 20 });
  listed = "made"; disk.set("from-message.txt", 9);
  await wait(90);
  expect(view.container.querySelector('[data-workspace-path="from-message.txt"]')).toBeTruthy();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

it("never labels another folder's same name Just added after reopening", async () => {
  const view = await show();
  slow = 50;
  await drag(view, "drop", [file("one.txt")]);
  view.unmount();
  await wait(120);
  expect(disk.get("one.txt")).toBe(4);
  listed = "other"; disk = new Map([["one.txt", 9]]);
  const again = await show({ onAskAbout: () => {} });
  expect(again.container.textContent).not.toContain("Just added");
  expect(again.container.textContent).not.toContain("Ask Sable");
  expect(again.container.querySelector('[data-workspace-path="one.txt"]')?.textContent).toContain("9 B");
});

it("checks the batch again at Ask", async () => {
  const asked = vi.fn(), view = await show({ onAskAbout: asked });
  await drag(view, "drop", [file("one.txt"), file("two.txt")]);
  await wait();
  listed = "other";
  await act(async () => button(view, "Ask Sable about these").click());
  await wait();
  expect(asked).not.toHaveBeenCalled();
  expect(view.container.textContent).not.toContain("Just added");
});

it("retry reuses the destination that refused the first attempt", async () => {
  const view = await show(), usual = answer;
  answer = () => ({ status: 500, body: { code: "write-failed" } });
  await drag(view, "drop", [file("again.txt")]);
  await wait();
  const first = lastRequest.headers["x-murage-batch"];
  answer = usual;
  await act(async () => button(view, "Try again: again.txt").click());
  await wait();
  expect([first, lastRequest.headers["x-murage-batch"], disk.get("again.txt")]).toEqual([batchId, batchId, 4]);
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it.each(["folder-changed", "unverified"])("keeps the publication warning after refresh and a message (%s)", async warning => {
  const view = await show({ onAskAbout: vi.fn() });
  answer = path => ({ status: 201, body: { relativePath: path, bytes: 4, warning } });
  await drag(view, "drop", [file("one.txt"), ...(warning === "folder-changed" ? [file("next.txt")] : [])]);
  await wait();
  listed = "other";
  await view.again({ sentMark: "next" });
  view.unmount();
  const reopened = await show({ onAskAbout: vi.fn() });
  const text = reopened.container.textContent!;
  expect([sent.length, text.includes("Added “one.txt”"), text.includes("The folder moved or was replaced."),
    text.includes("Murage can’t confirm the file is still there."), text.includes("Ask Sable"), text.includes("Just added"), text.includes("next.txt")])
    .toEqual([1, true, warning === "folder-changed", warning === "unverified", false, false, warning === "folder-changed"]);
});

it.each(["reopen", "Ask", "refresh"])("removes a replaced file before %s", async action => {
  const asked = vi.fn(), props = { onAskAbout: asked, probeMs: action === "refresh" ? 20 : 60_000 };
  let view = await show(props);
  await drag(view, "drop", [file("one.txt"), file("two.txt")]);
  await wait();
  expect(view.container.textContent).toContain("Just added");
  uploads = uploads.filter(([, path]) => path !== "one.txt");
  if (action === "reopen") { view.unmount(); view = await show(props); }
  if (action === "Ask") await act(async () => button(view, "Ask Sable about these").click());
  await wait(60);
  const rows = [...view.container.querySelectorAll('[aria-label="Just added"] [data-workspace-path]')];
  expect([rows.map(item => item.getAttribute("data-workspace-path")), asked.mock.calls.length]).toEqual([["two.txt"], 0]);
});

it("lost Keep both receipt says Look in Files first and offers no retry", async () => {
  const view = await show();
  await drag(view, "drop", [file("plan.md")]);
  await wait();
  answer = () => null;
  await act(async () => button(view, "Keep both").click());
  await wait();
  const id = new URL(lastRequest.url.split(" ")[1]!, "http://x").searchParams.get("uploadId")!;
  disk.set("plan (2).md", 4);
  await act(async () => lastRequest.onerror?.());
  await wait();
  const row = workspaceAdds(scope).get().rows[0]!;
  const lookup = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("uploadId="));
  const query = new URL(String(lookup?.[0]), "http://x").searchParams;
  expect([query.get("path"), query.get("uploadId")]).toEqual(["plan (2).md", id]);
  await act(async () => workspaceAdds(scope).retry(row.id));
  await wait();
  expect([sent.length, row.uploadId, !!button(view, "Try again: plan.md"), view.container.textContent?.includes("Look in Files first")]).toEqual([2, id, false, true]);
});

const directory = (name: string, createReader = vi.fn()) => ({ kind: "file", webkitGetAsEntry: () => ({ name, isDirectory: true, createReader }), getAsFile: () => file(name, 0) });

it.each(["folder-changed", "unverified"])("localizes skipped folders and the %s notice with their names", async warning => {
  await setLocale("de");
  try {
    const view = await show();
    answer = path => ({ status: 201, body: { relativePath: path, bytes: 4, warning } });
    await drag(view, "drop", [], ["Files"], [directory("Fotos"), directory("A & B")]);
    await drag(view, "drop", [file("plan.txt")]);
    await wait();
    const notices = [...view.container.querySelectorAll('[role="alert"]')].map(row => row.textContent);
    expect(notices).toEqual([
      "Ordner lassen sich noch nicht hinzufügen. Diese Ordner wurden ausgelassen (Fotos, A & B).",
      warning === "folder-changed"
        ? "„plan.txt“ wurde hinzugefügt. Der Ordner wurde verschoben oder ersetzt."
        : "„plan.txt“ wurde hinzugefügt. Murage kann nicht bestätigen, dass die Datei noch da ist.",
    ]);
  } finally { await setLocale("en"); }
});

it("preserves the named notice when a drop starts during search", async () => {
  const view = await show();
  await search(view);
  await drag(view, "drop", [], ["Files"], [directory("notes")]);
  await drag(view, "drop", [file("one.txt")]);
  await wait();
  await view.again({ sentMark: "next" });
  expect([disk.get("one.txt"), view.container.textContent?.includes("Folders can’t be added yet. Left out notes")]).toEqual([4, true]);
});

it.each(["mixed", "only"])("names folders through search and later drops without reading them (%s)", async mode => {
  const asked = vi.fn(), view = await show({ onAskAbout: asked });
  const single = file("one.txt"), other = file("two.txt"), read = vi.fn();
  const item = (f: File) => ({ kind: "file", webkitGetAsEntry: () => ({ name: f.name, isFile: true }), getAsFile: () => f });
  await drag(view, "drop", [], ["Files"], [directory("photos", read), ...(mode === "mixed" ? [item(single), item(other)] : []), directory("empty", read)]);
  await wait();
  const notice = "Folders can’t be added yet. Left out photos, empty";
  expect([sent, read.mock.calls.length, view.container.textContent?.includes(notice), view.container.textContent?.includes("could not be read")])
    .toEqual([mode === "mixed" ? ["PUT /api/workspace-files/add one.txt desktop listed", "PUT /api/workspace-files/add two.txt desktop listed"] : [], 0, true, false]);
  if (mode === "mixed") {
    expect(lastRequest.headers["x-murage-manifest"]).toBeUndefined();
    await act(async () => button(view, "Ask Sable about these").click());
    expect(asked.mock.calls[0]?.slice(0, 2)).toEqual([scope, [{ relativePath: "one.txt", bytes: 4 }, { relativePath: "two.txt", bytes: 4 }]]);
  }
  await search(view);
  await drag(view, "drop", [], ["Files"], [directory("other", read), item(file("three.txt"))]);
  await wait();
  await view.again({ sentMark: "next" });
  expect([disk.get("three.txt"), view.container.textContent?.split("Folders can’t be added yet.").length,
    view.container.textContent?.includes(notice + ", other"), read.mock.calls.length]).toEqual([4, 2, true, 0]);
});

it("recovers a numbered upload only by the same receipt", async () => {
  const view = await show();
  await drag(view, "drop", [file("plan.md")]);
  await wait();
  answer = () => null;
  await act(async () => button(view, "Keep both").click());
  await wait();
  const id = new URL(lastRequest.url.split(" ")[1]!, "http://x").searchParams.get("uploadId")!;
  disk.set("plan (2).md", 4);
  uploads.push([id, "plan (2).md"]);
  receipt = { relativePath: "plan (2).md", bytes: 4, uploadId: id };
  await act(async () => lastRequest.onerror?.());
  await wait();
  const row = workspaceAdds(scope).get().rows[0]!;
  expect([row.state, row.relativePath, row.uploadId, sent.length]).toEqual(["added", "plan (2).md", id, 2]);
});

it("shows a drive refusal before sending the upload", async () => {
  const view = await show();
  vi.mocked(fetch).mockImplementation(async (_input, init) => init?.method === "POST"
    ? Response.json({ code: "unsafe-drive", error: "Choose a folder on the same drive as Murage." }, { status: 500 })
    : Response.json({}));
  await drag(view, "drop", [file("one.txt")]);
  await wait();
  expect([sent, view.container.querySelector("[data-why]")?.textContent]).toEqual([[], "Choose a folder on the same drive as Murage."]);
});

async function search(view: { container: HTMLElement }) {
  const input = view.container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "plan");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(350);
  expect(view.container.querySelector('[data-testid="workspace-search-count"]')!.textContent).toContain("match");
}

it.each(["list", "search"])("names every failure above successes past twelve (%s)", async mode => {
  const view = await show(), usual = answer;
  answer = path => path === "photo.txt" ? { status: 403, body: { code: "private-file" } } : usual(path);
  await drag(view, "drop", [...Array.from({ length: 12 }, (_, i) => file(i + ".txt")), file("photo.txt"),
    ...Array.from({ length: 13 }, (_, i) => file(".hidden" + i))]);
  await wait(200);
  if (mode === "search") {
    await search(view);
  }
  const text = view.container.textContent!, at = text.indexOf("photo.txt");
  expect([adding(view).length, at >= 0, text.includes(".hidden12"), mode === "search" || text.indexOf("Just added") > at]).toEqual([14, true, true, true]);
});

it("the clash question names every loose file", async () => {
  const view = await show();
  const names = Array.from({ length: 14 }, (_, i) => "taken-" + i + ".txt");
  for (const name of names) disk.set(name, 2);
  await drag(view, "drop", names.map(name => file(name)));
  await wait(200);
  const question = view.container.querySelector('[role="alertdialog"]')?.textContent;
  expect(names.filter(name => !question?.includes(name))).toEqual([]);
});

it("keeps the path without guessing after a lost reply and a moved destination", async () => {
  const view = await show();
  answer = () => null;
  await drag(view, "drop", [file("one.txt"), file("next.txt")]);
  await wait();
  listed = "other";
  await act(async () => lastRequest.onerror?.());
  await wait();
  view.unmount();
  const reopened = await show({ onAskAbout: vi.fn() });
  const text = reopened.container.textContent!;
  expect([sent.length, text.includes("one.txt"), text.includes("can't say whether this file was added"), text.includes("next.txt"),
    text.includes("Just added"), text.includes("Ask Sable")]).toEqual([1, true, true, true, false, false]);
});

it("keeps an unverified outcome if the file changed while Files was closed", async () => {
  const view = await show();
  slow = 50;
  await drag(view, "drop", [file("one.txt")]);
  view.unmount();
  await wait(120);
  uploads = [];
  disk.delete("one.txt");
  const reopened = await show({ onAskAbout: vi.fn() });
  const text = reopened.container.textContent!;
  expect([text.includes("Added “one.txt”"), text.includes("Murage can’t confirm the file is still there."),
    text.includes("Just added"), text.includes("Ask Sable")]).toEqual([true, true, false, false]);
});

it.each([false, true])("lost upload answers keep the attempted name out of Not added (keep both %s)", async keep => {
  const view = await show(), target = keep ? "plan (2).md" : "notes.md";
  answer = path => path === target ? null : { status: 409, body: { code: "already-exists" } };
  await drag(view, "drop", [file(keep ? "plan.md" : target)]);
  await wait();
  if (keep) {
    await act(async () => button(view, "Keep both").click());
    await wait();
  }
  disk.set(target, 4);
  await act(async () => lastRequest.onerror?.());
  await wait();
  const warning = view.container.querySelector('[role="alert"]');
  expect([view.container.textContent?.includes("Not added"), warning?.textContent?.includes(target), !!button(view, "Try again: " + target)]).toEqual([false, true, !keep]);
});

it("removes a deleted upload from Just added during search", async () => {
  const view = await show({ probeMs: 20 });
  await drag(view, "drop", [file("one.txt"), file("two.txt")]);
  await wait();
  await search(view);
  const recent = () => [...view.container.querySelectorAll('[aria-label="Just added"] [data-workspace-path]')].map(row => row.getAttribute("data-workspace-path"));
  expect(recent()).toEqual(["one.txt", "two.txt"]);
  disk.delete("one.txt");
  uploads = uploads.filter(([, path]) => path !== "one.txt");
  await wait(80);
  expect(recent()).toEqual(["two.txt"]);
});

it("Ask names the number added when one file failed", async () => {
  const view = await show({ onAskAbout: () => {} }), usual = answer;
  answer = path => path === "photo.txt" ? { status: 403, body: { code: "private-file" } } : usual(path);
  await drag(view, "drop", [file("one.txt"), file("two.txt"), file("photo.txt")]);
  await wait();
  expect(view.container.textContent).toContain("photo.txt");
  expect(view.container.textContent).toContain("Ask Sable about 2 files");
});

it("the remaining uploads can be opened from Just added", async () => {
  const view = await show();
  await drag(view, "drop", Array.from({ length: 14 }, (_, i) => file("read-" + i + ".txt")));
  await wait(200);
  expect(button(view, "2 more")).toBeTruthy();
  await act(async () => button(view, "2 more").click());
  expect(view.container.textContent).toContain("read-13.txt");
});
