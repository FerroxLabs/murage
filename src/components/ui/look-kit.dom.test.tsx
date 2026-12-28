// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The shared parts of the one look (README.md here): what each says and does in every state. Sizes, touch targets and
// the page's own width need a real browser: src/e2e/look-kit.human.spec.ts.
import { act, useState } from "react";
import { Check, Clock, RefreshCw, X } from "lucide-react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "@/testing/dom-harness";
import { Answer } from "./Answer";
import { Badge, Count, Dot } from "./Badge";
import { ActionLine, Button, IconButton, useButtonAction } from "./Button";
import { Card } from "./Card";
import { Checkbox } from "./Checkbox";
import { Chip, Chips } from "./Chip";
import { Dialog } from "./Dialog";
import { EmptyState } from "./EmptyState";
import { Field, Select, TextArea } from "./Field";
import { FormRow } from "./FormRow";
import { Menu, MenuRow } from "./Menu";
import { Notice, QuietLine } from "./Notice";
import { Columns, PageArea, PageHead } from "./PageArea";
import { RadioRows } from "./RadioRow";
import { Row, Rows, ThreadRow } from "./Row";
import { Segmented } from "./Segmented";
import { SettingsCard } from "./SettingsCard";
import { SidebarRow } from "./SidebarRow";
import { Skeleton } from "./Skeleton";
import { useSaved } from "./use-saved";
import { SwitchRow } from "./Switch";
import { Tile, TileGrid } from "./Tile";
import { Tabs } from "./Tabs";
import { Sheet } from "./Sheet";
import { ErrorCard } from "./ErrorCard";
import { UndoToast } from "./UndoToast";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.useRealTimers(); });

const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });

/** A backup whose answer the test gives. */
function backup() {
  let settle!: { resolve: () => void; reject: (cause: unknown) => void };
  const work = vi.fn(() => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
  function Case() {
    const action = useButtonAction(work, { working: "Backing up", done: "Backed up" });
    return <><Button kind="primary" icon={RefreshCw} action={action}>Back up now</Button><IconButton icon={RefreshCw} name="Back up" action={action} /><ActionLine action={action} /></>;
  }
  const { container } = mount(<Case />);
  const [button, icon] = container.querySelectorAll("button");
  return { work, button: button!, icon: icon!, line: container.querySelector<HTMLElement>(".lk-line")!, finish: (how: "resolve" | "reject", cause?: unknown) => act(async () => { settle[how](cause as never); }) };
}

describe("a button answers every press", () => {
  it("without an action of its own, keeps the busy and held state its caller gives it", () => {
    const { container } = mount(<><Button aria-busy="true" aria-disabled>Send</Button><IconButton icon={RefreshCw} name="Send" aria-busy="true" aria-disabled /><Button>Send</Button></>);
    const [button, icon, plain] = container.querySelectorAll("button");
    for (const held of [button!, icon!]) expect([held.getAttribute("aria-busy"), held.getAttribute("aria-disabled")]).toEqual(["true", "true"]);
    expect([plain!.hasAttribute("aria-busy"), plain!.hasAttribute("aria-disabled")]).toEqual([false, false]);
  });

  it("says it works at once, keeps the focus and ignores a second press", async () => {
    const { work, button, icon, line } = backup();
    button.focus();
    await click(button);
    expect(button.textContent).toBe("Backing up");
    expect(button.dataset.state).toBe("working");
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(icon.getAttribute("aria-label")).toBe("Back up: Backing up");
    expect(line.textContent).toBe("Backing up");
    expect(line.hasAttribute("data-held")).toBe(true);
    await click(button);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("says Done for 1.2 seconds and then goes back to its own word", async () => {
    vi.useFakeTimers();
    const { work, button, line, finish } = backup();
    await click(button);
    await finish("resolve");
    expect(button.textContent).toBe("Backed up");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toBe("Backed up");
    await click(button);
    expect(work).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1199); });
    expect(button.dataset.state).toBe("done");
    act(() => { vi.advanceTimersByTime(1); });
    expect(button.textContent).toBe("Back up now");
    expect(button.dataset.state).toBeUndefined();
  });

  it("says what went wrong in the line, offers Try again, and that runs it again", async () => {
    const { work, button, line, finish } = backup();
    await click(button);
    await finish("reject", new Error("The disk is full."));
    expect(button.textContent).toBe("Try again");
    expect(line.textContent).toBe("The disk is full.");
    await click(button);
    expect(work).toHaveBeenCalledTimes(2);
    expect(button.textContent).toBe("Backing up");
    await finish("reject", { code: 500 });
    expect(line.textContent).toBe("That did not work. Try again.");
  });

  it("holds room for its longest word without saying it", () => {
    const { button } = backup();
    expect([...button.querySelectorAll<HTMLElement>(".lk-btn-size")].map((part) => part.dataset.word)).toEqual(["Backing up", "Backed up", "Try again", "Back up now"]);
    expect(button.textContent).toBe("Back up now");
  });

  it("holds room for its own label too, with the icon after it", () => {
    function Case() {
      const action = useButtonAction(async () => undefined, { working: "Checking", done: "Done" });
      return <><Button action={action}>Check again</Button><Button icon={RefreshCw} after={X} action={action}>Check {2} disks{false} again</Button></>;
    }
    const [plain, both] = mount(<Case />).container.querySelectorAll("button");
    const held = (button: Element) => [...button.querySelectorAll<HTMLElement>(".lk-btn-size")].map((part) => [part.dataset.word, part.getAttribute("data-own"), part.hasAttribute("data-icon"), part.hasAttribute("data-after")]);
    expect(held(plain!)).toContainEqual(["Check again", "", false, false]);
    expect(held(both!)).toContainEqual(["Check 2 disks again", "", true, true]);
    expect(plain!.textContent).toBe("Check again");
  });

  it("is a plain button that never submits a form, and switches off", async () => {
    const onClick = vi.fn(), onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const { container } = mount(<form onSubmit={onSubmit}><Button onClick={onClick}>Open</Button><Button disabled onClick={onClick}>Off</Button><IconButton icon={X} name="Close Health" onClick={onClick} /></form>);
    const [open, off, close] = container.querySelectorAll("button");
    await click(open); await click(off); await click(close);
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(open!.dataset.kind).toBe("secondary");
    expect(close!.getAttribute("aria-label")).toBe("Close Health");
    expect(close!.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("a row", () => {
  it("is one button named by its title, with its own buttons beside it and never inside it", async () => {
    const onOpen = vi.fn(), approve = vi.fn();
    const { container } = mount(<Rows label="Needs you"><Row title="Send 14 emails" meta="Atlas, 4 min ago" onOpen={onOpen} actions={<Button onClick={approve}>Approve</Button>} /></Rows>);
    const hit = container.querySelector<HTMLButtonElement>(".lk-row-hit")!;
    expect(hit.textContent).toBe("Send 14 emails");
    expect(document.getElementById(hit.getAttribute("aria-describedby")!)!.textContent).toBe("Atlas, 4 min ago");
    expect(container.querySelector("button button")).toBeNull();
    await click(container.querySelector(".lk-btn"));
    expect([approve.mock.calls.length, onOpen.mock.calls.length]).toEqual([1, 0]);
    await click(hit);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("draws the arrow only when the row opens and nothing else stands at the right", () => {
    const { container } = mount(<Rows><Row title="a" onOpen={() => {}} /><Row title="b" onOpen={() => {}} trail="07:00" /><Row title="c" /></Rows>);
    expect([...container.querySelectorAll("li")].map((row) => row.querySelectorAll(".lk-row-arrow").length)).toEqual([1, 0, 0]);
    expect(container.querySelectorAll("li")[2]!.querySelector("button")).toBeNull();
  });

  it("says whether it is open, and shows what is in it", () => {
    const row = (open: boolean) => <Rows><Row title="Other engines" expanded={open} onOpen={() => {}}>{open && <p>Twenty</p>}</Row></Rows>;
    const { container, rerender } = mount(row(false));
    expect(container.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    rerender(row(true));
    expect(container.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".lk-row-under")!.textContent).toBe("Twenty");
  });
});

describe("the parts a screen reader meets", () => {
  it("a card is named by its title, and has no head without one", () => {
    const { container } = mount(<><Card title="Needs you" count={2} loud>x</Card><Card>y</Card></>);
    const [named, plain] = container.querySelectorAll("section");
    expect(document.getElementById(named!.getAttribute("aria-labelledby")!)!.textContent).toBe("Needs you");
    expect(named!.querySelector(".lk-count")!.textContent).toBe("2");
    expect(plain!.querySelector("h2")).toBeNull();
    expect(plain!.hasAttribute("aria-labelledby")).toBe(false);
  });

  it("a filter chip says on or off, and a chip that opens something says neither", () => {
    const { container } = mount(<Chips label="Filters"><Chip on count={3}>Approvals</Chip><Chip on={false}>Results</Chip><Chip dot="ok">22 apps connected</Chip></Chips>);
    expect([...container.querySelectorAll("button")].map((chip) => chip.getAttribute("aria-pressed"))).toEqual(["true", "false", null]);
    expect(container.firstElementChild!.getAttribute("aria-label")).toBe("Filters");
  });

  it("notice, answer and skeleton speak their words, and their buttons stay outside the spoken part", () => {
    const go = <Button>Sign in</Button>;
    const { container } = mount(<><Notice tone="bad" title="Claude is signed out" text="38 bots wait." action={go} /><Answer tone="warn" icon={Clock} title="A backup is overdue." actions={go} /><Skeleton shape="rows" label="Loading Today" count={2} /></>);
    const spoken = [...container.querySelectorAll("[role=status]")];
    expect(spoken.map((part) => part.textContent)).toEqual(["Claude is signed out38 bots wait.", "A backup is overdue.", "Loading Today"]);
    expect(spoken.some((part) => part.querySelector("button"))).toBe(false);
    expect(container.querySelectorAll(".lk-item")).toHaveLength(2);
  });

  it("field and select carry their label and pass everything else on", () => {
    const change = vi.fn();
    const { container } = mount(<><Field label="Search all chats" type="search" placeholder="Search" /><Select label="Bot" defaultValue="b" onChange={change}><option value="a">Any</option><option value="b">Moss</option></Select></>);
    expect(container.querySelector("input")!.getAttribute("aria-label")).toBe("Search all chats");
    expect(container.querySelector("input")!.type).toBe("search");
    const select = container.querySelector("select")!;
    expect([select.getAttribute("aria-label"), select.value]).toEqual(["Bot", "b"]);
    act(() => { select.value = "a"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(change).toHaveBeenCalledTimes(1);
  });

  it("quiet line, empty state, badge and count say their words", () => {
    const { container } = mount(<><QuietLine icon={Clock}>Nothing else today.</QuietLine><EmptyState icon={Clock} title="No chats yet" text="Say hello." actions={<Button>New chat</Button>} /><Badge tone="ok" icon={Check}>Ready</Badge><Count value={18} /></>);
    expect(container.textContent).toBe("Nothing else today.No chats yetSay hello.New chatReady18");
  });
});

describe("segmented", () => {
  it("moves and chooses with the arrows, wraps, and keeps one stop in the tab order", () => {
    const onPick = vi.fn();
    const { container } = mount(<Segmented label="How much Today shows" value="calm" onPick={onPick} options={[{ value: "calm", label: "Calm" }, { value: "detailed", label: "Detailed" }]} />);
    const [calm, detailed] = container.querySelectorAll<HTMLButtonElement>("[role=radio]");
    expect([calm!.tabIndex, detailed!.tabIndex]).toEqual([0, -1]);
    act(() => calm!.focus());
    press("ArrowLeft");
    expect(onPick).toHaveBeenLastCalledWith("detailed");
    expect(document.activeElement).toBe(detailed);
    act(() => calm!.click());
    expect(onPick).toHaveBeenCalledTimes(1);
  });
});

describe("the page area", () => {
  it("puts the title in a level one heading with its buttons beside it", () => {
    const { container } = mount(<PageArea head><PageHead id="t" title="Health"><IconButton icon={X} name="Close" /></PageHead></PageArea>);
    expect(container.querySelector("h1#t")!.textContent).toBe("Health");
    expect(container.querySelector(".lk-page")!.hasAttribute("data-head")).toBe(true);
  });

  it("draws no empty column, and the other columns stay mounted when the first one goes", () => {
    const { container, rerender } = mount(<Columns first="needs" second={<input />} third="team" />);
    const day = container.querySelector("input");
    expect(container.querySelector<HTMLElement>(".lk-cols")!.dataset.n).toBe("3");
    rerender(<Columns first={null} second={<input />} third="team" />);
    expect(container.querySelector<HTMLElement>(".lk-cols")!.dataset.n).toBe("2");
    expect(container.querySelectorAll(".lk-stack")).toHaveLength(2);
    expect(container.querySelector("input")).toBe(day);
  });
});

/** A setting whose save the test ends. `keep` is what the screen reads back. */
function setting(checked = false) {
  let end!: { resolve: () => void; reject: (cause: unknown) => void };
  const save = vi.fn((_next: boolean) => new Promise<void>((resolve, reject) => { end = { resolve, reject }; }));
  const row = (now: boolean) => <SwitchRow label="Play a sound" help="When a task ends." checked={now} onSave={save} words={{ failed: "The sound is still off." }} />;
  const view = mount(row(checked));
  const control = view.container.querySelector<HTMLButtonElement>("[role=switch]")!;
  return {
    save, control, on: () => control.getAttribute("aria-checked") === "true",
    says: () => document.getElementById(control.getAttribute("aria-describedby")!)!.textContent,
    again: () => [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Try again"),
    read: (now: boolean) => view.rerender(row(now)),
    finish: (how: "resolve" | "reject", cause?: unknown) => act(async () => { end[how](cause as never); }),
  };
}

describe("a setting that saves at once", () => {
  it("shows the new value before the answer, keeps the focus and takes no second press while it saves", async () => {
    const { save, control, on, finish } = setting();
    control.focus();
    await click(control);
    expect([on(), control.getAttribute("aria-busy"), control.disabled]).toEqual([true, "true", false]);
    await click(control);
    expect(save.mock.calls).toEqual([[true]]);
    await finish("resolve");
    expect(on(), "kept, also before the screen reads it back").toBe(true);
    expect(document.activeElement).toBe(control);
  });

  it("goes back when the save fails, says so in place of the help, and Try again saves the same change", async () => {
    const { save, control, on, says, again, finish } = setting();
    expect(says()).toBe("When a task ends.");
    await click(control);
    await finish("reject", { code: 500 });
    expect(on()).toBe(false);
    expect(says()).toBe("The sound is still off.");
    again()!.focus();
    await click(again());
    expect(save.mock.calls).toEqual([[true], [true]]);
    expect(on()).toBe(true);
    expect(again()).toBeUndefined();
    expect(document.activeElement, "the button is gone, the keyboard is not").toBe(control);
  });

  it("believes what the screen reads: a change that was kept although its answer got lost is not called failed", async () => {
    const { control, on, says, again, read, finish } = setting();
    await click(control);
    await finish("reject", { code: 500 });
    read(true);
    await act(async () => {});
    expect([on(), says(), again()]).toEqual([true, "When a task ends.", undefined]);
  });

  it("never shows a failed save as saved, also before the screen has read the change before it", async () => {
    const { control, on, says, again, finish } = setting();
    await click(control);
    await finish("resolve");
    await click(control);
    await finish("reject", { code: 500 });
    await act(async () => {});
    expect([on(), says()], "back to what is known to be kept, and it says the save failed").toEqual([true, "The sound is still off."]);
    expect(again()).toBeDefined();
  });

  it("a save that works counts over a reading that came in while it ran", async () => {
    const { control, on, read, finish } = setting();
    await click(control);
    await finish("resolve");
    await click(control);
    read(true);
    expect(on(), "what was pressed stays while it saves").toBe(false);
    await finish("resolve");
    expect(on()).toBe(false);
  });

  it("a second change in the same moment is not taken for the one that was saved", async () => {
    let saving!: ReturnType<typeof useSaved<string>>;
    let keep!: () => void;
    const onSave = vi.fn((_next: string) => new Promise<void>((resolve) => { keep = resolve; }));
    const Font = () => { saving = useSaved<string>("inter", onSave); return <output>{saving.value}</output>; };
    const { container } = mount(<Font />);
    await act(async () => { saving.change("system"); saving.change("mono"); });
    await act(async () => keep());
    expect(onSave.mock.calls).toEqual([["system"]]);
    expect(container.textContent).toBe("system");
  });

  it("after Try again the keyboard is on the control that saves, not on the first one in its row", async () => {
    let fail!: () => void;
    const onSave = () => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error()); });
    // off before and after the failure: the switch is not a "chosen one", only the row's description points at it
    const { container } = mount(<SwitchRow label="Quiet hours" checked={false} onSave={onSave}><input aria-label="Start" /><input aria-label="End" /></SwitchRow>);
    const control = container.querySelector<HTMLElement>("[role=switch]")!;
    await click(control);
    await act(async () => fail());
    const again = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    again.focus();
    await click(again);
    expect(document.activeElement).toBe(control);
  });

  it("after Try again in a row of choices the keyboard is on the chosen one", async () => {
    const retry = vi.fn();
    const { container } = mount(
      <FormRow label="Approvals" save={{ retry, action: { phase: "error", error: "Not kept.", words: { working: "Saving", done: "Saved" }, run: async () => undefined } }}>
        <RadioRows label="Approvals" value="auto" onPick={() => undefined} options={[{ value: "ask", title: "Ask first" }, { value: "auto", title: "Auto" }]} />
      </FormRow>,
    );
    await click([...container.querySelectorAll("button")].find((button) => button.textContent === "Try again"));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(container.querySelector("input:checked"));
  });

  it("follows a change made somewhere else", async () => {
    const { control, on, read, finish } = setting();
    await click(control);
    await finish("resolve");
    read(true);
    read(false);
    expect(on()).toBe(false);
  });
});

describe("the settings parts", () => {
  it("a form row says its help or what is wrong to the control itself", () => {
    const row = (error?: string) => <FormRow label="Your email" help="For your setup guide." error={error}>{(says) => <Field label="Your email" {...says} />}</FormRow>;
    const { container, rerender } = mount(row());
    const input = container.querySelector("input")!;
    const said = () => document.getElementById(input.getAttribute("aria-describedby")!)!.textContent;
    expect([said(), input.getAttribute("aria-invalid")]).toEqual(["For your setup guide.", null]);
    rerender(row("That address does not look right."));
    expect([said(), input.getAttribute("aria-invalid")]).toEqual(["That address does not look right.", "true"]);
  });

  it("a settings card is named by its title and opens its longer help in place", async () => {
    const { container } = mount(<SettingsCard title="Notifications" info={{ name: "About notifications", text: "Banners come from your computer." }} data-card="n">x</SettingsCard>);
    const card = container.querySelector("section")!;
    expect(document.getElementById(card.getAttribute("aria-labelledby")!)!.textContent).toBe("Notifications");
    expect(card.dataset.card).toBe("n");
    const info = card.querySelector("button")!;
    expect([info.getAttribute("aria-label"), info.getAttribute("aria-expanded"), card.textContent]).toEqual(["About notifications", "false", "Notificationsx"]);
    await click(info);
    expect(info.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(info.getAttribute("aria-controls")!)!.textContent).toBe("Banners come from your computer.");
  });

  it("radio rows are one group named by their titles, and a choice that is off cannot be made", async () => {
    const onPick = vi.fn();
    const { container } = mount(<RadioRows label="Approvals" value="ask" onPick={onPick} options={[{ value: "ask", title: "Ask first", meta: "Asks each time." }, { value: "auto", title: "Auto" }, { value: "none", title: "No limits", meta: "Set this on your computer.", off: true }]} />);
    expect(container.querySelector("[role=radiogroup]")!.getAttribute("aria-label")).toBe("Approvals");
    const all = [...container.querySelectorAll("input")];
    expect(new Set(all.map((input) => input.name)).size).toBe(1);
    expect(all.map((input) => [input.checked, input.disabled])).toEqual([[true, false], [false, false], [false, true]]);
    expect(document.getElementById(all[0]!.getAttribute("aria-labelledby")!)!.textContent).toBe("Ask first");
    expect(document.getElementById(all[0]!.getAttribute("aria-describedby")!)!.textContent).toBe("Asks each time.");
    await click(all[2]); await click(container.querySelectorAll("label")[1]);
    expect(onPick.mock.calls).toEqual([["auto"]]);
  });

  it("a checkbox answers a press on its words, and a bare one still has a name", async () => {
    const onChange = vi.fn();
    const { container } = mount(<><Checkbox label="Brief me" meta="At 8." checked={false} onChange={onChange} /><Checkbox bare label="When idle" checked onChange={onChange} /></>);
    await click(container.querySelector(".lk-pick-title"));
    await click(container.querySelectorAll("input")[1]);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
    expect(container.querySelectorAll("input")[1]!.getAttribute("aria-label")).toBe("When idle");
  });

  it("a tile opens as one button, and says no fact when there is none", async () => {
    const onOpen = vi.fn();
    const { container } = mount(<TileGrid label="Your setup"><Tile icon={Clock} title="Backups" onOpen={onOpen} /></TileGrid>);
    expect(container.querySelector("ul")!.getAttribute("aria-label")).toBe("Your setup");
    expect([container.textContent, container.querySelectorAll("button").length]).toEqual(["Backups", 1]);
    await click(container.querySelector("button"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("a side row", () => {
  it("says which one is open and its state in a word, with its own buttons beside it", async () => {
    const onOpen = vi.fn(), more = vi.fn();
    const { container } = mount(<><SidebarRow name="Moss" selected lead={null} state={{ kind: "working", word: "Working" }} actions={<IconButton icon={X} name="Archive Moss" onClick={more} />} onOpen={onOpen} data-bot="m" /><SidebarRow name="Juno" lead={null} trail="3 hr" onOpen={onOpen} /></>);
    const [moss, archive, juno] = container.querySelectorAll("button");
    expect([moss!.getAttribute("aria-label"), moss!.getAttribute("aria-current"), juno!.textContent, juno!.getAttribute("aria-current")]).toEqual(["Moss, Working", "true", "Juno", null]);
    expect(moss!.closest<HTMLElement>("[data-bot]")!.dataset.bot).toBe("m");
    expect(container.querySelector("button button")).toBeNull();
    await click(archive);
    expect([more.mock.calls.length, onOpen.mock.calls.length]).toEqual([1, 0]);
  });
});

describe("menu and dialog", () => {
  it("a menu opens on the chosen row, moves, chooses once and gives the focus back first", async () => {
    const seen: string[] = [];
    const { container } = mount(<Menu label="Approvals" trigger={(props) => <Button {...props}>Ask first</Button>}>
      <MenuRow label="Auto" detail="Asks less." chosen={false} onSelect={() => seen.push(`auto, focus on ${document.activeElement!.textContent}`)} />
      <MenuRow label="Ask first" chosen onSelect={() => seen.push("ask")} />
      <MenuRow label="No limits" detail="Set this on your computer." chosen={false} off onSelect={() => seen.push("none")} />
    </Menu>);
    const button = container.querySelector("button")!;
    expect([button.getAttribute("aria-haspopup"), button.getAttribute("aria-expanded")]).toEqual(["menu", "false"]);
    await click(button);
    const rows = [...container.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
    expect(document.getElementById(button.getAttribute("aria-controls")!)!.getAttribute("aria-label")).toBe("Approvals");
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(document.activeElement).toBe(rows[1]);
    press("ArrowDown");
    await click(rows[2]);
    expect([seen, document.activeElement]).toEqual([[], rows[2]]);
    press("ArrowDown");
    expect(document.activeElement, "it wraps").toBe(rows[0]);
    await click(rows[0]);
    expect(seen).toEqual(["auto, focus on Ask first"]);
    expect(container.querySelector("[role=menu]")).toBeNull();
  });

  it("Escape closes the menu and nothing under it", async () => {
    const under = vi.fn();
    document.addEventListener("keydown", under);
    try {
      const { container } = mount(<Menu label="More" trigger={(props) => <Button {...props}>More</Button>}><MenuRow label="Rename" onSelect={() => {}} /></Menu>);
      await click(container.querySelector("button"));
      expect(press("Escape").defaultPrevented).toBe(true);
      expect(container.querySelector("[role=menu]")).toBeNull();
      expect(document.activeElement).toBe(container.querySelector("button"));
      expect(under).not.toHaveBeenCalled();
    } finally { document.removeEventListener("keydown", under); }
  });

  it("a dialog is shut before onClose runs, also when the screen ignores it (README)", () => {
    const open: boolean[] = [];
    const { container } = mount(<Dialog title="Saving" onClose={() => { open.push(container.querySelector("dialog")!.open); }} />);
    const dialog = container.querySelector("dialog")!;
    act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect([open, dialog.open]).toEqual([[false], false]);
  });

  it("a dialog is named, closes once on Cancel, and draws Close only when it has no buttons", async () => {
    const onClose = vi.fn();
    const { container, rerender } = mount(<Dialog title="Choose a bot" text="It gets everything." onClose={onClose} actions={<Button>Cancel</Button>}>list</Dialog>);
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Choose a bot");
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe("It gets everything.");
    expect(container.querySelector("[aria-label=Close]")).toBeNull();
    const pick = document.createElement("input");
    dialog.append(pick);
    act(() => { pick.dispatchEvent(new Event("cancel", { bubbles: true })); });
    expect(onClose, "a file field's own cancel is not the dialog's").not.toHaveBeenCalled();
    pick.remove();
    act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<Dialog key="2" title="What each level does" onClose={onClose} />);
    await click(container.querySelector("[aria-label=Close]"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("shared window and menu controls", () => {
  it("More opens with Right, Escape goes back one level and a choice closes both", async () => {
    const select = vi.fn();
    const { container } = mount(<Menu label="Options" trigger={props => <Button {...props}>Options</Button>}>
      <MenuRow label="More" submenu={<MenuRow label="Duplicate" onSelect={select} />} />
    </Menu>);
    const trigger = container.querySelector("button")!;
    await click(trigger);
    const more = document.activeElement;
    press("ArrowRight");
    expect(document.activeElement?.textContent).toBe("Duplicate");
    press("Escape");
    expect(document.activeElement).toBe(more);
    await click(more);
    await click(document.activeElement);
    expect(select).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector("[role=menu]")).toBeNull();
  });

  it("opens on the first usable row and keeps the reason and the time readable", async () => {
    const { container } = mount(<Menu label="Options" trigger={props => <Button {...props}>Options</Button>}>
      <MenuRow label="Archive" detail="Keep one bot" off onSelect={vi.fn()} />
      <MenuRow label="Pause" note="Until noon" onSelect={vi.fn()} />
    </Menu>);
    await click(container.querySelector("button"));
    expect(document.activeElement?.textContent).toContain("Until noon");
    press("ArrowUp");
    expect(document.activeElement?.textContent).toContain("Keep one bot");
    await click(document.activeElement);
    expect(container.querySelector("[role=menu]")).toBeTruthy();
  });

  it("the form window can close without committing", async () => {
    const leave = vi.fn(), save = vi.fn();
    const { container } = mount(<Dialog title="Routine" size={560} actions={<Button onClick={save}>Save</Button>} onClose={leave} />);
    const close = container.querySelector("[aria-label=Close]");
    expect(close).toBeTruthy();
    await click(close);
    expect(leave).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
});

it("Undo centres in the page remaining beside a resized sidebar", async () => {
  const sidebar = document.createElement("aside");
  sidebar.setAttribute("data-native-view-overlay", "");
  let width = 300;
  sidebar.getBoundingClientRect = () => new DOMRect(0, 0, width, 800);
  document.body.append(sidebar);
  try {
    const { container } = mount(<UndoToast view={{ id: 1, message: "Hidden", canUndo: true, undoing: false, action: null, detail: null, extra: [] }}
      onUndo={vi.fn()} onAction={vi.fn()} onDismiss={vi.fn()} />);
    const toast = container.querySelector<HTMLElement>("[data-undo-toast]")!;
    expect(toast.style.left).toBe(`${(window.innerWidth + width) / 2}px`);
    width = 80;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(toast.style.left).toBe(`${(window.innerWidth + width) / 2}px`);
    await act(async () => { sidebar.toggleAttribute("inert", true); });
    expect(toast.style.left).toBe(`${window.innerWidth / 2}px`);
  } finally { sidebar.remove(); }
});

describe("page and panel parts", () => {
  it("arrows select the next tab and Home returns focus and selection to the first", () => {
    function Choices() {
      const [value, onPick] = useState("week");
      return <Tabs label="Routines" value={value} onPick={onPick} options={[{ value: "week", label: "Week" }, { value: "list", label: "List", count: 2 }]} />;
    }
    const { container } = mount(<Choices />);
    const week = container.querySelector<HTMLElement>('[role=tab][aria-selected=true]')!;
    week.focus();
    press("ArrowRight");
    expect(document.activeElement?.textContent).toContain("List");
    expect(week.tabIndex).toBe(-1);
    press("Home");
    expect(document.activeElement).toBe(week);
    expect(week.getAttribute("aria-selected")).toBe("true");
  });

  it("Escape returns from a sheet to its list and read-only facts keep their actions", async () => {
    const change = vi.fn(), leave = vi.fn();
    const opener = mount(<Button>Open</Button>).container.querySelector("button")!;
    opener.focus();
    const { container } = mount(<Sheet title="Run" onClose={leave}><dl>
      <FormRow readOnly label="When">Monday<Button onClick={change}>Change</Button></FormRow>
    </dl></Sheet>);
    expect(container.querySelector("dt")?.textContent).toBe("When");
    const button = container.querySelector<HTMLButtonElement>("dd button")!;
    button.focus();
    await click(button);
    expect(change).toHaveBeenCalledOnce();
    press("Escape");
    expect(leave).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps details folded until asked, copies only those details and leaves retry independent", async () => {
    const retry = vi.fn(), writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const { container } = mount(<ErrorCard icon={X} title="Could not open" text="Try again" details="No response"
        action={<Button onClick={retry}>Retry</Button>} />);
      const toggle = container.querySelector("[aria-expanded]")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(writeText).not.toHaveBeenCalled();
      await click(toggle);
      expect(container.querySelector("pre")?.textContent).toBe("No response");
      await click(container.querySelector("[data-details] button"));
      expect(writeText).toHaveBeenCalledWith("No response");
      expect(retry).not.toHaveBeenCalled();
      await click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await click(container.querySelector("button"));
      expect(retry).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("a current thread can be opened and a multiline field keeps line breaks", async () => {
    const open = vi.fn();
    const { container } = mount(<><Rows><ThreadRow current status={<Dot tone="ok" />} title="Notes" meta="Done" onOpen={open} /></Rows>
      <TextArea label="Instructions" defaultValue={"Read\nReply"} /></>);
    await click(container.querySelector("button[aria-current]"));
    expect(open).toHaveBeenCalledOnce();
    expect(container.querySelector("textarea")?.value).toBe("Read\nReply");
  });
});

it("on a narrow screen More opens after a short hover and the named back row returns", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  try {
    const { container } = mount(<Menu label="Options" title="Moss" trigger={props => <Button {...props}>Options</Button>}>
      <MenuRow label="More" submenu={<MenuRow label="Duplicate" onSelect={vi.fn()} />} />
    </Menu>);
    await click(container.querySelector("button"));
    const more = container.querySelector<HTMLElement>("[role=menuitem]")!;
    act(() => { more.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); vi.advanceTimersByTime(149); });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    act(() => { vi.advanceTimersByTime(1); });
    const back = container.querySelector<HTMLElement>('[role=menuitem]:not([aria-haspopup])');
    expect(back?.textContent).toBe("Moss");
    await click(back);
    expect(document.activeElement).toBe(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");
  } finally { vi.unstubAllGlobals(); }
});

it("a menu can keep an inline editor open and give the action its full spoken name", async () => {
  function Rename() {
    const [editing, edit] = useState(false);
    return <Menu label="Options" trigger={props => <Button {...props}>Options</Button>}>
      {editing ? <Field label="Name" autoFocus /> : <MenuRow label="Rename" aria-label="Rename project" keepOpen onSelect={() => edit(true)} />}
    </Menu>;
  }
  const { container } = mount(<Rename />);
  await click(container.querySelector("button"));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Rename project");
  await click(document.activeElement);
  const input = container.querySelector("input")!;
  expect(input).toBe(document.activeElement);
  expect(input.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))).toBe(true);
  press("Escape");
  expect(document.activeElement).toBe(container.querySelector("button"));
});
