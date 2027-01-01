// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { initialState, type Bot } from "../state/store";
import { SidebarCreateMenu } from "./SidebarMenus";
import { LazyOverlay } from "./LazyOverlay";
import { BotContextMenu, SectionPicker, RoomContextMenu } from "./SidebarRowMenus";
import { ArchivedBotsPanel, ArchivedChannelsPanel } from "./SidebarArchived";
import { ConfirmDelete } from "./ConfirmDelete";
import { TeamFeedbackToast } from "./TeamFeedbackToast";
import { archiveFeedback } from "./Sidebar";
import { SnoozePopover } from "./SnoozeChoices";
import { RenameTitle } from "./RenameTitle";
import { NewRoomPanel } from "./NewRoomPanel";
import NewProjectDialog from "./NewProjectDialog";
import { TeamLibraryPanel } from "./TeamLibraryPanel";
import { TeamExportDialog } from "./TeamExportDialog";
import { BundleImportDialog } from "./BundleImportDialog";
import { asAnswer } from "../state/answer-tag";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), state: {} as unknown }));
vi.mock("../state/store", async original => ({ ...await original<typeof import("../state/store")>(), useStore: () => store, api: store.api }));
const bot = { id: "one", name: "Robin", section: "Studio", tasks: [], messages: [], modelSelection: { instanceId: "model" } } as unknown as Bot;
const anchor = { x: 20, y: 30, botId: bot.id };
const noop = () => {};
const button = (name: string) => [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === name || el.getAttribute("aria-label") === name);
const click = (el: HTMLElement) => act(() => el.click());
const type = (value: string) => act(() => {
  const input = document.querySelector("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  store.state = { ...initialState, bots: [bot] };
  store.api.mockReset().mockImplementation(() => new Promise(() => {}));
  store.dispatch.mockReset();
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); vi.useRealTimers(); });

it("More opens with Right, gives a reason for unavailable actions and returns with Left", () => {
  mount(h(BotContextMenu, { menu: anchor, onClose: noop, onArchive: noop, onToggleHidden: noop, onRequestDelete: noop, onMoveToSection: noop }));
  expect(button("More")).toBeTruthy();
  expect(document.activeElement).toBe(button("Settings"));
  press("ArrowRight", button("More")!);
  expect(document.body.textContent).toContain("Nothing unread");
  press("ArrowLeft");
  expect(button("Duplicate")).toBeUndefined();
  expect(document.activeElement).toBe(button("More"));
});

it("moving to No team clears the assignment", () => {
  const assign = vi.fn();
  mount(h(SectionPicker, { anchor, current: "Studio", onAssign: assign, onClose: noop }));
  expect(button("No team")).toBeTruthy();
  click(button("No team")!);
  expect(assign).toHaveBeenCalledWith("");
});

it("snooze identifies the conversation before a custom time is chosen", () => {
  mount(h(SnoozePopover, { ...anchor, threadId: "chat", name: bot.name, onDone: noop, onClose: noop }));
  expect(document.body.textContent).toContain("Snooze Robin until");
  click(button("Pick a time…")!);
  expect(document.querySelector('input[type="datetime-local"]')).toBe(document.activeElement);
});

it("the pointer can cancel a draft rename without saving it", () => {
  const commit = vi.fn();
  mount(h(RenameTitle, { value: bot.name, onCommit: commit }));
  press("Enter", document.querySelector('[role="button"]')!);
  type("Draft");
  expect(button("Cancel")).toBeTruthy();
  click(button("Cancel")!);
  expect(commit).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(bot.name);
});

it("a channel can use an existing team and a checked bot", () => {
  mount(h(NewRoomPanel, { onClose: noop }));
  const team = document.querySelector("select");
  expect(team).toBeTruthy();
  act(() => { team!.value = [...team!.options].find(option => option.text === "Studio")!.value; team!.dispatchEvent(new Event("change", { bubbles: true })); });
  click(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  click(button("Create channel")!);
  expect(store.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "createGroup", section: "Studio", memberIds: ["one"] }));
});

it("a blank purpose marks the project field invalid without creating", async () => {
  store.api.mockResolvedValue({ members: [bot] });
  mount(h(NewProjectDialog, { onClose: noop }));
  await settle();
  click(button("Create project")!);
  expect(document.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  expect(store.api).not.toHaveBeenCalledWith("/api/projects", expect.anything());
});

it("a sidebar delete cannot bypass a missing count and retries only for the current bot", async () => {
  vi.useFakeTimers();
  const confirm = vi.fn();
  const props = { name: bot.name, kind: "bot", detail: "Gone", facts: [{ label: "Chats", value: "One conversation" }], preview: { botId: bot.id }, onConfirm: confirm, onCancel: noop };
  mount(h(ConfirmDelete, props));
  type(" ROBIN ");
  act(() => { vi.advanceTimersByTime(10000); });
  expect(button("Delete bot")?.disabled).toBe(true);
  press("Enter", document.querySelector("input")!);
  expect(confirm).not.toHaveBeenCalled();
  store.api.mockResolvedValue({ savedFiles: 1, messages: 4, email: { address: "robin@example.org", confirm: "approved" } });
  click(button("Try again")!);
  await settle();
  expect(document.body.textContent).toContain("4 messages");
  click(button("What else stays")!);
  expect(document.body.textContent).toContain("Murage never changes another conversation");
  type(" ROBIN ");
  press("Enter", document.querySelector("input")!);
  click(button("Delete bot")!);
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ emailConfirm: "approved" });
});

it("distinguishes same-named archived bots through confirmation and deletes the chosen one", async () => {
  const bots = [{ ...bot, title: "Editor" }, { ...bot, id: "two", title: "Designer" }];
  store.api.mockResolvedValue({ savedFiles: 0 });
  mount(h(ArchivedBotsPanel, { bots, groups: [], onClose: noop, onRestored: noop, onDeleted: noop }));
  expect(document.body.textContent).toContain("Editor");
  expect(document.body.textContent).toContain("Designer");
  click(button("Delete… Robin (Designer)")!);
  await settle();
  const dialog = document.querySelector("input")!.closest('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Designer");
  expect(dialog.textContent).not.toContain("Editor");
  type(bot.name);
  click(button("Delete bot")!);
  expect(store.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "deleteBot", botId: "two", archived: true }));
});

it("archived bot actions leave a failed count locked", async () => {
  store.api.mockRejectedValue(new Error("offline"));
  mount(h(ArchivedBotsPanel, { bots: [bot], groups: [], onClose: noop, onRestored: noop, onDeleted: noop }));
  expect(button("Delete… Robin")).toBeTruthy();
  click(button("Delete… Robin")!);
  await settle();
  type(bot.name);
  expect(button("Delete bot")?.disabled).toBe(true);
  expect(store.dispatch).not.toHaveBeenCalled();
});

it("archive offers the short route to the list and restores the named bot", async () => {
  const undo = vi.fn();
  mount(h(TeamFeedbackToast, { feedback: archiveFeedback(bot), onUndoBot: undo, onUndoTeam: noop }));
  expect(document.body.textContent).toContain("find it under + › Archived bots");
  await act(async () => button("Restore")!.click());
  expect(undo).toHaveBeenCalledWith({ id: bot.id, name: bot.name });
});

it("Library source supports arrow navigation to Import", () => {
  mount(h(LazyOverlay, { name: "team-library", kind: "window", covers: "always", onDismiss: noop, onRetry: noop },
    h(TeamLibraryPanel, { onClose: noop, onImported: noop, returnFocusRef: { current: null } })));
  press("ArrowRight", button("Explore")!);
  expect(button("Import")?.getAttribute("aria-checked")).toBe("true");
  click(button("Explore")!);
  const tabs = document.querySelector('[role=tablist][aria-label="Library view"]')!;
  const tab = (label: string) => [...tabs.querySelectorAll<HTMLElement>('[role=tab]')].find(el => el.textContent?.startsWith(label))!;
  click(tab("Bots"));
  expect(tab("Bots").getAttribute("aria-selected")).toBe("true");
  click(tab("Teams"));
  expect(tab("Teams").getAttribute("aria-selected")).toBe("true");
});

it("export offers the short exclusions before selecting a bot", async () => {
  store.api.mockResolvedValue({ bots: [{ ...bot, playbookKeys: [] }], routines: [], playbooks: [] });
  mount(h(TeamExportDialog, { onClose: noop, onExported: noop }));
  await settle();
  expect(document.body.textContent).toContain("Never included: sign-ins, chats, private memory and permissions.");
  click(button("Select team")!);
  expect(button("Preview selection")?.disabled).toBe(false);
});

it("an import can be closed from the heading without installing", () => {
  const close = vi.fn(), imported = vi.fn();
  mount(h(BundleImportDialog, { archivePath: "sample.zip", fileName: "sample.zip", onClose: close, onImported: imported }));
  expect(button("Close")).toBeTruthy();
  click(button("Close")!);
  expect(close).toHaveBeenCalledOnce();
  expect(imported).not.toHaveBeenCalled();
});

it("the named action menu moves by arrow, adds a skill to this bot, and closes on Escape", () => {
  const close = vi.fn();
  mount(h(BotContextMenu, { menu: anchor, onClose: close, onArchive: noop, onToggleHidden: noop, onRequestDelete: noop, onMoveToSection: noop }));
  const menu = document.querySelector('[role=menu][aria-label="Actions for Robin"]')!;
  expect(menu.querySelector('[role=separator]')).toBeTruthy();
  press("ArrowDown");
  expect(document.activeElement).toBe(button("Add a skill"));
  expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
  press("Escape");
  expect(close).toHaveBeenCalledOnce();
  click(button("Add a skill")!);
  expect(store.dispatch.mock.calls.map(([action]) => action)).toEqual([
    { type: "select", id: bot.id }, { type: "toggleSettings", open: true, botId: bot.id, intent: { section: "skills", addSkill: true } },
  ]);
});

it("the two named create choices explain what each opens", () => {
  const channel = vi.fn(), project = vi.fn();
  mount(h(SidebarCreateMenu, { archivedCount: 0, onNewBot: noop, onNewTeam: noop, onNewChannel: channel, onNewProject: project, onExport: noop, onArchived: noop }));
  const rows = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')];
  click(rows.find(row => row.textContent?.includes("New channel") && row.textContent.includes("A chat with several bots"))!);
  expect(channel).toHaveBeenCalledOnce();
  click(rows.find(row => row.textContent?.includes("New project") && row.textContent.includes("Work, files and chat in one place"))!);
  expect(project).toHaveBeenCalledOnce();
});

it.each(["channel", "project"])("Archive and Delete %s are separate actions with the correct target", noun => {
  const group = { id: "studio", name: "Studio", channelProject: noun === "project" ? { goal: "Publish" } : undefined };
  store.state = { ...initialState, groups: [group] };
  const archive = vi.fn(), remove = vi.fn();
  mount(h(RoomContextMenu, { menu: { x: 0, y: 0, groupId: group.id }, onClose: noop, onRequestDelete: remove, onArchive: archive, onMoveToSection: noop }));
  const archiveRow = button("Archive")!, deleteRow = button("Delete " + noun + "…")!;
  archiveRow.focus();
  press("ArrowDown");
  expect(document.activeElement).toBe(deleteRow);
  click(archiveRow);
  expect(archive).toHaveBeenCalledWith(group);
  expect(remove).not.toHaveBeenCalled();
  click(deleteRow);
  expect(remove).toHaveBeenCalledWith(group);
});

it.each(["channel", "project"] as const)("the %s form labels its name and offers a team picker", kind => {
  mount(h(NewRoomPanel, { kind, onClose: noop }));
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent?.toLowerCase()).toBe("new " + kind);
  expect(document.querySelector("input")?.getAttribute("aria-label")).toBe(kind === "project" ? "Project name" : "Channel name");
  const team = dialog.querySelector("select")!;
  expect(team.textContent).toContain("Studio");
  const create = [...team.options].find(option => option.text === "New team…");
  if (kind === "channel") {
    act(() => { team.value = create!.value; team.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(dialog.querySelector('input[aria-label="New team name"]')).toBeTruthy();
    return;
  }
  expect(create).toBeUndefined();
  expect(dialog.textContent).toContain("What is it about?");
  expect(dialog.textContent).toContain("This becomes the instructions every bot in here follows.");
  click(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  expect(button("Create project")?.disabled).toBe(true);
  const goal = dialog.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(goal, "Publish");
    goal.dispatchEvent(new Event("input", { bubbles: true }));
    team.value = [...team.options].find(option => option.text === "Studio")!.value; team.dispatchEvent(new Event("change", { bubbles: true }));
  });
  click(button("Create project")!);
  expect(store.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "createGroup", bulletin: "Publish", channelProject: { goal: "Publish" }, section: "Studio" }));
});

it("moving a project cannot create a team", () => {
  mount(h(SectionPicker, { anchor, current: "Studio", allowCreate: false, onAssign: noop, onClose: noop }));
  expect(button("Studio")).toBeTruthy();
  expect(document.querySelector("input")).toBeNull();
});

it.each(["bot", "channel"])("offers Snooze only on desktop with a handler for this %s", kind => {
  const group = { id: "room", name: "News" };
  store.state = { ...initialState, bots: [bot], groups: [group] };
  const snooze = vi.fn();
  const show = (snoozable: boolean, onSnooze?: typeof snooze) => {
    const props = { snoozable, onSnooze, onClose: noop, onArchive: noop, onRequestDelete: noop, onMoveToSection: noop };
    mount(kind === "bot" ? h(BotContextMenu, { ...props, menu: anchor, onToggleHidden: noop })
      : h(RoomContextMenu, { ...props, menu: { ...anchor, groupId: group.id } }));
  };
  show(false, snooze);
  expect(button("Snooze…")).toBeUndefined();
  cleanup();
  show(true);
  expect(button("Snooze…")).toBeUndefined();
  cleanup();
  show(true, snooze);
  click(button("Snooze…")!);
  expect(snooze).toHaveBeenCalledWith(kind === "bot" ? bot : group);
});

it("Archived channels offers individual and bulk restore from the create menu", async () => {
  const open = vi.fn();
  mount(h(SidebarCreateMenu, { archivedCount: 0, archivedChannelCount: 2, onArchivedChannels: open,
    onNewBot: noop, onNewTeam: noop, onNewChannel: noop, onNewProject: noop, onExport: noop, onArchived: noop }));
  click([...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(row => row.textContent?.includes("Archived channels"))!);
  expect(open).toHaveBeenCalledOnce();
  cleanup();
  const groups = ["One", "Two"].map(name => ({ id: name, name, hidden: true, messages: [] })) as unknown as typeof initialState.groups;
  store.api.mockImplementation(async (path: string) =>
    asAnswer({ group: { ...groups.find(group => path === `/api/groups/${group.id}`), hidden: false } }));
  mount(h(ArchivedChannelsPanel, { groups, onRestored: noop, onClose: noop }));
  expect(document.body.textContent).toContain("Every message is still here. Restore one and it comes straight back.");
  click(button("Restore")!);
  await settle();
  expect(store.api).toHaveBeenCalledWith("/api/groups/One", { method: "PATCH", body: JSON.stringify({ hidden: false }) });
  click(button("Restore all")!);
  await settle();
  expect(store.api).toHaveBeenCalledWith("/api/groups/Two", { method: "PATCH", body: JSON.stringify({ hidden: false }) });
});

it("Restore survives eight seconds and explains the first archive", () => {
  vi.useFakeTimers();
  const dismiss = vi.fn();
  mount(h(TeamFeedbackToast, { feedback: archiveFeedback(bot, true), onDismiss: dismiss, onUndoBot: noop, onUndoTeam: noop }));
  act(() => { vi.advanceTimersByTime(9000); });
  expect(dismiss).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("conversations, files and memory");
  expect(button("Restore")).toBeTruthy();
});

it("member Retry preserves project purpose and folder", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, "muragebox");
  Object.defineProperty(window, "muragebox", { configurable: true, value: { pickFolder: async () => "Studio" } });
  try {
    store.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ members: [bot] });
    mount(h(NewProjectDialog, { onClose: noop }));
    await settle();
    expect(button("Retry")).toBeTruthy();
    type("Publish");
    click(button("Add folder")!);
    await settle();
    click(button("Retry")!);
    await settle();
    expect(document.querySelector("input")?.value).toBe("Publish");
    expect(document.body.textContent).toContain("Studio");
    expect(button("Create project")?.disabled).toBe(false);
  } finally {
    if (descriptor) Object.defineProperty(window, "muragebox", descriptor);
    else Reflect.deleteProperty(window, "muragebox");
  }
});

it("the title and the named menu open this bot's settings, separately from rename", () => {
  const activate = vi.fn();
  mount(h(RenameTitle, { value: bot.name, onCommit: noop, onActivate: activate, showEditButton: true }));
  click(document.querySelector<HTMLButtonElement>('[title="Bot settings"]')!);
  expect(activate).toHaveBeenCalledOnce();
  click(document.querySelector<HTMLButtonElement>('[title="Rename bot"]')!);
  expect(document.querySelector("input")?.value).toBe(bot.name);
  cleanup();
  mount(h(BotContextMenu, { menu: anchor, onClose: noop, onArchive: noop, onToggleHidden: noop, onRequestDelete: noop, onMoveToSection: noop }));
  const menu = document.querySelector('[role=menu]')!;
  expect(document.getElementById(menu.getAttribute("aria-describedby")!)?.textContent?.trim()).toBe(bot.name);
  click(button("Settings")!);
  expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, botId: bot.id });
});

it.each([true, false])("changes the whole role for a bot with team leadership %s", leader => {
  store.state = { ...initialState, bots: [{ ...bot, chiefOfStaff: leader }], instances: [{ instanceId: "model", capabilities: { agentsMcp: true } }] };
  mount(h(BotContextMenu, { menu: anchor, onClose: noop, onArchive: noop, onToggleHidden: noop, onRequestDelete: noop, onMoveToSection: noop }));
  if (leader) {
    const archive = [...document.querySelectorAll("button")].find(el => el.textContent?.includes("Choose another lead for Studio first"));
    expect(archive?.getAttribute("aria-disabled")).toBe("true");
  }
  click(button("More")!);
  click(button(leader ? "Remove Team leader" : "Make Team leader")!);
  expect(store.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: bot.id, patch: { chiefOfStaff: !leader, chiefTier: leader ? null : "section", individual: false } });
});

it.each([["skills", "Skills"], ["bots", "Templates"], ["teams", "Library"]] as const)("names the %s entrance and closes the Library", (initialView, title) => {
  const close = vi.fn();
  mount(h(LazyOverlay, { name: "team-library", kind: "window", covers: "always", onDismiss: close, onRetry: noop },
    h(TeamLibraryPanel, { initialView, onClose: close, onImported: noop, returnFocusRef: { current: null } })));
  expect(document.querySelector("h2")?.textContent).toBe(title);
  expect(button("Close teams")).toBeUndefined();
  click(button("Close")!);
  expect(close).toHaveBeenCalledOnce();
});

it("1B2 V13 V15 filters a long channel roster and saves picks from both searches", () => {
  const bots = Array.from({ length: 9 }, (_, i) => ({ ...bot, id: String(i), name: "Bird " + i }));
  store.state = { ...initialState, bots: bots.slice(1) };
  const form = mount(h(NewRoomPanel, { onClose: noop }));
  const search = () => document.querySelector<HTMLInputElement>("fieldset input:not([type=checkbox])");
  expect(search()).toBeNull();
  store.state = { ...initialState, bots };
  form.rerender(h(NewRoomPanel, { onClose: noop }));
  expect(search()).toBeTruthy();
  for (const id of ["1", "8"]) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), " bIRD " + id);
      search()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelector("fieldset")?.textContent).not.toContain("Bird 2");
    click(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  }
  click(button("Create channel")!);
  expect(store.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "createGroup", memberIds: ["1", "8"] }));
});
