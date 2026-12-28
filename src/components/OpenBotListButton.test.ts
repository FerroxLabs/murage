// The phone's "Open bot list" button lives IN each main view's header row.
//
// It used to float over the chat column from App.tsx at a fixed top offset,
// which could only approximate the row's centre: on an iPhone and a Samsung
// the icon sat a few points above the bot's name while the ••• on the same row
// lined up. Same shape as the other component tests here: node, no jsdom,
// markup through renderToStaticMarkup, plus source contracts for where the
// button is mounted. The rendered geometry is measured in Chromium by
// src/e2e/chat-header.human.spec.ts.
import { createElement, createRef, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { BotListButton, BotListDrawerProvider, OpenBotListButton, PhoneBotListBar, type BotListDrawerControl } from "./OpenBotListButton";

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

function control(overrides: Partial<BotListDrawerControl> = {}): BotListDrawerControl {
  return { expanded: false, open: () => {}, buttonRef: createRef<HTMLButtonElement>(), takeFocusReturn: () => false, ...overrides };
}

function withDrawer(value: BotListDrawerControl | null, child: ReactElement): string {
  return renderToStaticMarkup(createElement(BotListDrawerProvider, { value, children: child }));
}

describe("OpenBotListButton", () => {
  it("renders the phone-only button with its name and expanded state", () => {
    const html = withDrawer(control(), createElement(OpenBotListButton));
    expect(html).toContain('aria-label="Open bot list"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/class="[^"]*\bmd:hidden\b/);
    // A flex item, never an overlay: that is the whole fix.
    expect(html).not.toMatch(/\babsolute\b/);
    expect(html).not.toMatch(/\btop-/);
    expect(withDrawer(control({ expanded: true }), createElement(OpenBotListButton))).toContain('aria-expanded="true"');
  });

  it("draws the same button as a back circle for the phone chat header, keeping its name, state and focus ref", () => {
    const html = withDrawer(control({ expanded: true }), createElement(OpenBotListButton, { circle: true }));
    expect(html).toContain('aria-label="Open bot list"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("data-open-bot-list");
    expect(html).toContain("data-bot-list-circle");
    expect(html).toMatch(/class="[^"]*\bmd:hidden\b/);
    expect(html).toMatch(/class="[^"]*\brounded-full\b/);
    expect(html).not.toMatch(/\babsolute\b/);
    // the plain button is unchanged
    const plain = withDrawer(control(), createElement(OpenBotListButton));
    expect(plain).not.toContain("data-bot-list-circle");
    expect(plain).toMatch(/class="[^"]*\brounded-md\b/);
  });

  it("renders nothing without a drawer to open (md+ fixtures, the calendar focus view)", () => {
    expect(renderToStaticMarkup(createElement(OpenBotListButton))).toBe("");
    expect(withDrawer(null, createElement(OpenBotListButton))).toBe("");
    expect(withDrawer(null, createElement(PhoneBotListBar))).toBe("");
  });

  it("opens the drawer and hands App its ref for focus return", () => {
    const open = vi.fn();
    const buttonRef = createRef<HTMLButtonElement>();
    const element = BotListButton({ control: control({ open, buttonRef }) });
    expect(isValidElement(element)).toBe(true);
    const props = element.props as { onClick: () => void; type: string };
    expect(props.type).toBe("button");
    props.onClick();
    expect(open).toHaveBeenCalledTimes(1);
    expect((element as unknown as { props: { ref?: unknown } }).props.ref ?? (element as unknown as { ref?: unknown }).ref).toBe(buttonRef);
  });

  it("gives a view without a header a phone-only row below the status bar", () => {
    const html = withDrawer(control(), createElement(PhoneBotListBar));
    expect(html).toContain('aria-label="Open bot list"');
    expect(html).toMatch(/^<div class="[^"]*\bitems-center\b[^"]*pt-\[calc\(0\.75rem\+env\(safe-area-inset-top\)\)\] md:hidden"/);
  });
});

describe("where the button is mounted", () => {
  it("is no longer drawn by App.tsx, which provides the drawer instead", () => {
    const app = read("../App.tsx");
    expect(app).not.toContain('aria-label="Open bot list"');
    expect(app).toContain("<BotListDrawerProvider value={drawerControl}>");
    // UX 1.0.13: the rail shows on every view, the calendar included, so the drawer is always on offer.
    expect(app).toContain("useBotListDrawer(true)");
    // A pick or Escape closes through the hook, which returns focus to the
    // button the NEXT view mounts; never a synchronous .focus() on the old
    // one (measured across view kinds in src/e2e/bot-list-focus.human.spec.ts).
    expect(app).toContain("onClose={closeDrawer}");
    expect(app).not.toMatch(/menuButtonRef/);
  });

  it("is the first item of the bot chat header's row", () => {
    const header = read("./ChatHeader.tsx");
    const row = header.slice(header.indexOf("data-chat-header\n"));
    const rowOpen = row.slice(0, row.indexOf(">\n") + 2);
    expect(rowOpen).toContain('"relative flex shrink-0 items-center gap-[8px] border-b');
    const firstChild = row.slice(rowOpen.length).replace(/\{\/\*[\s\S]*?\*\/\}/g, "").trimStart();
    // the phone header draws it as the back circle: same component, same focus return
    expect(firstChild.startsWith("<OpenBotListButton circle={phone} />")).toBe(true);
  });

  it("is the first item of the room header's title row", () => {
    const group = read("./GroupView.tsx");
    const at = group.indexOf("<OpenBotListButton />");
    expect(at).toBeGreaterThan(0);
    const before = group.slice(0, at);
    expect(before.slice(before.lastIndexOf("<div"))).toMatch(/^<div className="flex min-w-0 basis-full items-center gap-2[^"]*">\s*(\{\/\*[\s\S]*?\*\/\}\s*)?$/);
    expect(group.slice(at, at + 200)).toContain("{group.name}</span>");
  });

  it("is on every other main view a phone can reach", () => {
    for (const file of ["./TeamMapPage.tsx", "./SkillRecorderPage.tsx", "./BrowserWorkspace.tsx", "./LocalVmWorkspace.tsx", "./today/TodayView.tsx", "./needs/NeedsYouPageBody.tsx"]) {
      expect(read(file), file).toContain("<OpenBotListButton />");
    }
    // Health hands its button to the one header both its states draw (HealthExit.tsx HealthHeadTop), with that row's own size
    expect(read("./health/HealthPageBody.tsx")).toContain("menu={<OpenBotListButton className={HEALTH_MENU} />}");
    expect(read("./health/HealthExit.tsx")).toContain("menu={<OpenBotListButton className={HEALTH_MENU} />}");
    expect(read("./NoEngines.tsx")).toContain("<PhoneBotListBar />");
    expect(read("../App.tsx")).toContain("<PhoneBotListBar />");
  });

  it("stays on a phone while a room is still loading or failed to load (1.0.17)", () => {
    // The room view is its own chunk; until it arrives its header (and the
    // button in it) is not drawn, so the pane's spinner and its retry carry it.
    const fallback = read("./LazyFallback.tsx");
    const inline = fallback.slice(fallback.indexOf("if (inline)"), fallback.indexOf("overlay-inset"));
    expect(inline).toContain("<PhoneBotListBar />");
    const app = read("../App.tsx");
    const frame = app.slice(app.indexOf("const roomFrame"), app.indexOf("function Shell"));
    expect(frame).toContain("<PhoneBotListBar />");
    const rooms = app.match(/<LazyBoundary key=\{group\.id\}[^>]*>/g) ?? [];
    expect(rooms.length).toBe(2);
    for (const room of rooms) expect(room).toContain("frame={roomFrame}");
  });
});
