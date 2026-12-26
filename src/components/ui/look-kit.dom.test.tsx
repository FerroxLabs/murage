// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The shared parts of the one look (README.md here): what each says and does in every state. Sizes, touch targets and
// the page's own width need a real browser: src/e2e/look-kit.human.spec.ts.
import { act } from "react";
import { Check, Clock, RefreshCw, X } from "lucide-react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "@/testing/dom-harness";
import { Answer } from "./Answer";
import { Badge, Count } from "./Badge";
import { ActionLine, Button, IconButton, useButtonAction } from "./Button";
import { Card } from "./Card";
import { Chip, Chips } from "./Chip";
import { EmptyState } from "./EmptyState";
import { Field, Select } from "./Field";
import { Notice, QuietLine } from "./Notice";
import { Columns, PageArea, PageHead } from "./PageArea";
import { Row, Rows } from "./Row";
import { Segmented } from "./Segmented";
import { Skeleton } from "./Skeleton";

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
    expect([...button.querySelectorAll<HTMLElement>(".lk-btn-size")].map((part) => part.dataset.word)).toEqual(["Backing up", "Backed up", "Try again"]);
    expect(button.textContent).toBe("Back up now");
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
