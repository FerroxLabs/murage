// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The parts of the full Settings page before the page exists (settings-page-2 DESIGN.md): the state block, "Saved", the
// leave question and the bot chooser. What each says, does with the keyboard and says to a screen reader. Sizes, both
// themes and narrow windows are pictures, not tests.
import "@/lib/settings-copy";
import { act, useState } from "react";
import { Smartphone } from "lucide-react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "@/testing/dom-harness";
import { BotChooser, type ChooserBot } from "./BotChooser";
import { LeaveDialog } from "./LeaveDialog";
import { SavedMark, useSaved, type Saved } from "./SavedMark";
import { StateBlock } from "./StateBlock";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.useRealTimers(); });

const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const byText = (text: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === text);

/** A save whose answer the test gives. */
function deferred() {
  let resolve!: (value?: unknown) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function mark(props: { linger?: number; announceAfter?: number; failedText?: string } = {}) {
  let saved!: Saved;
  function Case() { saved = useSaved(); return <SavedMark saved={saved} {...props} />; }
  const view = mount(<Case />);
  const seen = () => view.container.querySelector("[aria-hidden='true']:not(svg)")?.textContent ?? "";
  const spoken = () => view.container.querySelector("[role='status']")!.textContent;
  const alert = () => view.container.querySelector("[role='alert']")?.textContent ?? "";
  return { view, get saved() { return saved; }, seen, spoken, alert };
}
const run = (work: () => unknown) => act(async () => { work(); await Promise.resolve(); });

describe("SavedMark", () => {
  it("says nothing until the save itself came back", async () => {
    const answer = deferred();
    const m = mark();
    expect([m.seen(), m.spoken()]).toEqual(["", ""]);
    await run(() => { void m.saved.save(() => answer.promise as Promise<boolean>); });
    expect([m.saved.phase, m.seen(), m.spoken()]).toEqual(["saving", "", ""]);
    await run(() => answer.resolve(true));
    await run(() => undefined);
    expect([m.saved.phase, m.seen()]).toEqual(["saved", "Saved"]);
    await act(() => new Promise<void>((done) => setTimeout(done, 5)));
    expect(m.spoken()).toBe("Saved");
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("no"))],
    ["answers false", () => Promise.resolve(false)],
    ["answers nothing, as a send that waits for no result does", () => Promise.resolve()],
    ["throws at once", () => { throw new Error("no"); }],
  ] as const)("a save that %s says it failed and never says Saved", async (_, work) => {
    const m = mark({ failedText: "That didn't save, so it is still off. Try again." });
    let wrote: boolean | undefined;
    await act(async () => { wrote = await m.saved.save(work as () => Promise<boolean>); });
    expect(wrote).toBe(false);
    expect([m.saved.phase, m.seen(), m.spoken(), m.alert()]).toEqual(["failed", "", "", "That didn't save, so it is still off. Try again."]);
  });

  it("Try again sends the same save, and Saved follows only its answer", async () => {
    const second = deferred();
    const work = vi.fn().mockRejectedValueOnce(new Error("no")).mockImplementationOnce(() => second.promise);
    const m = mark();
    await act(async () => { await m.saved.save(work); });
    byText("Try again")!.focus();
    await click(byText("Try again"));
    expect(work).toHaveBeenCalledTimes(2);
    expect([m.saved.phase, m.seen()]).toEqual(["saving", ""]);
    expect(document.activeElement).toBe(byText("Try again"));
    await click(byText("Try again"));
    expect(work).toHaveBeenCalledTimes(2);
    await act(async () => { second.resolve(true); });
    expect([m.saved.phase, m.alert()]).toEqual(["saved", ""]);
    expect(document.activeElement?.getAttribute("data-saved-mark")).toBe("saved");
  });

  it("an older save coming back late does not speak for a newer one", async () => {
    const older = deferred(), newer = deferred();
    const m = mark();
    await run(() => { void m.saved.save(() => older.promise as Promise<boolean>); void m.saved.save(() => newer.promise as Promise<boolean>); });
    await act(async () => { older.resolve(true); });
    expect([m.saved.phase, m.seen()]).toEqual(["saving", ""]);
    await act(async () => { newer.reject(new Error("no")); });
    expect(m.saved.phase).toBe("failed");
  });

  it("is read once after a pause in typing, not at every letter", async () => {
    vi.useFakeTimers();
    const m = mark({ announceAfter: 1000 });
    for (const letter of ["a", "ab", "abc"]) {
      await act(async () => { await m.saved.save(() => Promise.resolve(letter.length > 0)); });
      expect(m.seen()).toBe("Saved");
      act(() => { vi.advanceTimersByTime(400); });
      expect(m.spoken()).toBe("");
    }
    act(() => { vi.advanceTimersByTime(600); });
    expect(m.spoken()).toBe("Saved");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(m.seen()).toBe("Saved");
  });

  it("beside a switch it stays two seconds, then comes back with the next save", async () => {
    vi.useFakeTimers();
    const m = mark({ linger: 2000 });
    await act(async () => { await m.saved.save(() => Promise.resolve(true)); });
    act(() => { vi.advanceTimersByTime(1999); });
    expect(m.seen()).toBe("Saved");
    act(() => { vi.advanceTimersByTime(1); });
    expect([m.seen(), m.spoken()]).toEqual(["", ""]);
    await act(async () => { await m.saved.save(() => Promise.resolve(true)); });
    expect(m.seen()).toBe("Saved");
  });

  it("reset drops the word and any answer still on its way", async () => {
    const answer = deferred();
    const m = mark();
    await run(() => { void m.saved.save(() => answer.promise as Promise<boolean>); });
    await run(() => m.saved.reset());
    await act(async () => { answer.resolve(true); });
    expect([m.saved.phase, m.seen()]).toEqual(["idle", ""]);
  });
});

describe("LeaveDialog", () => {
  function leave() {
    const onKeep = vi.fn(), onLeave = vi.fn();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    function Case() {
      const [open, setOpen] = useState(true);
      return open ? <LeaveDialog onKeep={() => { onKeep(); setOpen(false); }} onLeave={() => { onLeave(); setOpen(false); }} /> : null;
    }
    mount(<Case />);
    return { onKeep, onLeave, opener };
  }

  it("asks with two answers only, named by its title, and starts on Keep editing", () => {
    leave();
    const dialog = $("[role='alertdialog']")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Leave without saving?");
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe("You have changes that aren't saved yet. Leaving discards them.");
    expect([...dialog.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Keep editing", "Leave without saving"]);
    expect(document.activeElement?.textContent).toBe("Keep editing");
  });

  it("Esc means Keep editing and focus goes back where it was", async () => {
    const { onKeep, onLeave, opener } = leave();
    const event = press("Escape");
    expect(event.defaultPrevented).toBe(true);
    expect([onKeep.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 0]);
    expect($("[role='alertdialog']")).toBeNull();
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  it("holds Tab inside", () => {
    leave();
    byText("Leave without saving")!.focus();
    press("Tab");
    expect(document.activeElement?.textContent).toBe("Keep editing");
  });

  it("a press beside the box keeps, and Leave leaves", async () => {
    const first = leave();
    await act(async () => { $("[data-settings-owned]")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    expect([first.onKeep.mock.calls.length, first.onLeave.mock.calls.length]).toEqual([1, 0]);
    cleanup();
    const second = leave();
    await click(byText("Leave without saving"));
    expect([second.onKeep.mock.calls.length, second.onLeave.mock.calls.length]).toEqual([0, 1]);
  });
});

describe("StateBlock", () => {
  it("says the state, the one main action and, for a problem, what to do", () => {
    mount(<StateBlock tone="warn" icon={Smartphone} title="On. The secure link is not on." text="It changed nothing." remedy="press Check again."
      primary={<button type="button">Check again</button>} second={<button type="button">Open the guide</button>} />);
    expect($("[role='status'] h2")!.textContent).toBe("On. The secure link is not on.");
    expect($("[data-state-block]")!.getAttribute("data-state-block")).toBe("warn");
    expect($("[role='status']")!.textContent).toBe("On. The secure link is not on.It changed nothing.What to do: press Check again.");
    expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Check again", "Open the guide"]);
  });

  it("the switch shows what is true and only asks", async () => {
    const onChange = vi.fn();
    mount(<StateBlock icon={Smartphone} title="On." toggle={{ label: "Use Murage from other devices", word: "On", checked: true, onChange }} />);
    const toggle = $("[role='switch']")!;
    expect([toggle.getAttribute("aria-label"), toggle.getAttribute("aria-checked")]).toEqual(["Use Murage from other devices", "true"]);
    await click(toggle);
    expect(onChange).toHaveBeenCalledWith(false);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("while checking draws no value and no button", () => {
    mount(<StateBlock checking icon={Smartphone} title="Checking this computer..." text="2 devices" remedy="x"
      toggle={{ label: "l", word: "On", checked: true, onChange: () => undefined }} primary={<button type="button">Add a device</button>} />);
    expect($("[data-state-block]")!.getAttribute("aria-busy")).toBe("true");
    expect(document.querySelectorAll("button")).toHaveLength(0);
    expect(document.body.textContent).toBe("Checking this computer...");
  });
});

const face = (id: string, name: string, patch: Partial<ChooserBot> = {}): ChooserBot => ({ id, name, color: "orange", ...patch }) as ChooserBot;
const roster = [
  face("sable", "Sable", { chiefOfStaff: true, chiefScope: "workspace" }), face("bear", "Bear"), face("moss", "Moss", { busy: true }),
  face("wren", "Wren", { section: "Sales" }), face("jett", "Jett", { section: "Sales" }), face("koa", "Koa", { section: "Operations" }),
];

function chooser(props: Partial<Parameters<typeof BotChooser>[0]> = {}) {
  const onPick = vi.fn(), onClose = vi.fn();
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  function Case() {
    const [open, setOpen] = useState(true);
    return open ? <BotChooser bots={roster} openId="sable" loaded anchor={{ left: 100, bottom: 50 }} {...props} onPick={onPick} onClose={() => { onClose(); setOpen(false); }} /> : null;
  }
  mount(<Case />);
  const input = () => $<HTMLInputElement>("[role='dialog'] input")!;
  const shown = () => [...document.querySelectorAll("[data-chooser-bot]")].map((el) => el.getAttribute("data-chooser-bot"));
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const focused = () => {
    const row = document.activeElement?.cloneNode(true) as Element;
    row.querySelectorAll('svg[aria-hidden="true"]').forEach(icon => icon.remove());
    return row.textContent ?? "";
  };
  const status = () => $("[role='dialog'] [role='status']")!.textContent;
  return { onPick, onClose, opener, input, shown, type, focused, status };
}

describe("BotChooser", () => {
  it("shows each same-name bot's team and role when filtering", async () => {
    const c = chooser({ bots: [face("one", "Wren", { section: "Design", chiefOfStaff: true }), face("two", "Wren", { section: "Sales" })] });
    await c.type("Wren");
    expect($("[data-chooser-bot=one]")!.textContent).toContain("Design · Team leader");
    expect($("[data-chooser-bot=two]")!.textContent).toContain("Sales · Team member");
    await click($("[data-chooser-bot=two]"));
    expect(c.onPick).toHaveBeenCalledWith("two");
  });

  it("is a named dialog that starts in the filter, with groups folded and the count", () => {
    const c = chooser();
    expect($("[role='dialog']")!.getAttribute("aria-label")).toBe("Choose a bot");
    expect(document.activeElement).toBe(c.input());
    expect(c.input().getAttribute("aria-label")).toBe("Find a bot");
    expect(c.shown()).toEqual(["sable", "bear", "moss"]);
    expect(c.status()).toBe("6 bots you can open");
    expect([...document.querySelectorAll("[aria-expanded]")].map((el) => [el.textContent, el.getAttribute("aria-expanded")])).toEqual([["Sales, bots: 2", "false"], ["Operations, bots: 1", "false"]]);
  });

  it("each row says its name, what it is doing and its place", () => {
    const c = chooser();
    press("ArrowDown");
    expect(c.focused()).toBe("Sable · Chief of Staff, open now, 1 of 6");
    press("ArrowDown"); press("ArrowDown");
    expect(c.focused()).toBe("Moss · working, 3 of 6");
  });

  it("opens the group of the bot in front", () => {
    const c = chooser({ openId: "koa" });
    expect(c.shown()).toEqual(["sable", "bear", "moss", "koa"]);
  });

  it("says working only while a bot works, not while it waits for a yes or gives no sign of life", () => {
    chooser({ bots: [face("a", "Ada", { busy: true, activity: "working" }), face("b", "Bo", { busy: true, activity: "waiting-on-you" }),
      face("c", "Cy", { busy: true, activity: "no-signal" }), face("d", "Di", { busy: true })] });
    expect([...document.querySelectorAll("[data-chooser-bot]")].filter((row) => row.textContent!.includes("working")).map((row) => row.getAttribute("data-chooser-bot"))).toEqual(["a", "d"]);
  });

  it("the filter is a search box", () => {
    const c = chooser();
    expect(c.input().type).toBe("search");
  });

  it("while words stand in the filter a group's name is a heading, not a button that does nothing", async () => {
    const c = chooser();
    await c.type("e");
    expect(c.shown()).toEqual(["sable", "bear", "wren", "jett"]);
    expect(document.querySelectorAll("[aria-expanded]")).toHaveLength(0);
    expect([...document.querySelectorAll("[role='dialog'] button")].map((row) => row.closest("[data-chooser-bot]")?.getAttribute("data-chooser-bot") ?? row.querySelector("[data-chooser-bot]")?.getAttribute("data-chooser-bot"))).toEqual(["sable", "bear", "wren", "jett"]);
    expect([...document.querySelectorAll("[role='dialog'] h4")].map((head) => head.textContent)).toEqual(["Sales, bots: 2"]);
  });

  it("is as wide as approved, and a group's arrow stands before its name", () => {
    chooser();
    expect($("[role='dialog']")!.className).toContain("w-[min(340px,");
    const group = $("[aria-expanded]")!;
    expect(group.firstElementChild!.tagName.toLowerCase()).toBe("svg");
    expect(document.querySelectorAll("[role='dialog'] .lk-row-arrow")).toHaveLength(0);
  });

  it("moves with the arrows, Home and End, and back into the filter", () => {
    const c = chooser();
    press("ArrowDown"); press("End");
    expect(c.focused()).toBe("Operations, bots: 1");
    press("ArrowDown");
    expect(c.focused()).toBe("Operations, bots: 1");
    press("Home");
    expect(c.focused()).toContain("Sable");
    press("ArrowUp");
    expect(document.activeElement).toBe(c.input());
  });

  it("folds a group with Right and Left, and Left on a member goes to its group", () => {
    const c = chooser();
    press("ArrowDown"); press("End"); press("ArrowUp");
    expect(c.focused()).toBe("Sales, bots: 2");
    press("ArrowRight");
    expect(c.shown()).toEqual(["sable", "bear", "moss", "wren", "jett"]);
    press("ArrowDown");
    expect(c.focused()).toContain("Wren");
    press("ArrowLeft");
    expect(c.focused()).toBe("Sales, bots: 2");
    press("ArrowLeft");
    expect(c.shown()).toEqual(["sable", "bear", "moss"]);
  });

  it("finds a bot inside a folded group, and Enter opens the first match", async () => {
    const c = chooser();
    await c.type("je");
    expect(c.shown()).toEqual(["jett"]);
    expect(c.status()).toBe("1 bot you can open");
    press("Enter");
    expect(c.onPick).toHaveBeenCalledWith("jett");
  });

  it("says when nothing matches, and Enter then opens nothing", async () => {
    const c = chooser();
    await c.type("zzz");
    expect(c.status()).toBe("No bots match.");
    press("Enter");
    expect(c.onPick).not.toHaveBeenCalled();
  });

  it("says no bots only once the app has answered", () => {
    expect(chooser({ bots: [], loaded: false }).status()).toBe("");
    cleanup();
    expect(chooser({ bots: [] }).status()).toContain("No bots yet.");
  });

  it("a press on a row opens that bot", async () => {
    const c = chooser();
    await click($("[data-chooser-bot='bear']")!.closest("button"));
    expect(c.onPick).toHaveBeenCalledWith("bear");
  });

  it("Esc closes it, keeps the key from what is under it and gives focus back to its button", async () => {
    const c = chooser();
    press("ArrowDown");
    const under = vi.fn();
    window.addEventListener("keydown", (event) => { if (!event.defaultPrevented) under(); }, { once: true });
    press("Escape");
    expect(c.onClose).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
    await settle();
    expect(document.activeElement).toBe(c.opener);
  });

  it("a press beside it closes it, a press inside does not, and Tab stays inside", async () => {
    const c = chooser();
    const down = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    expect($("[role='dialog']")!.getAttribute("aria-modal")).toBe("true");
    const last = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].at(-1)!;
    last.focus();
    press("Tab");
    expect(document.activeElement).toBe(c.input());
    await down($("[role='dialog']")!);
    expect(c.onClose).not.toHaveBeenCalled();
    await down($("[data-settings-owned]")!);
    expect(c.onClose).toHaveBeenCalledTimes(1);
  });

  it("says the section stays only when the page does keep it", () => {
    chooser();
    expect(document.body.textContent).not.toContain("Same page opens");
    cleanup();
    chooser({ samePage: true });
    expect(document.body.textContent).toContain("Same page opens");
  });
});
