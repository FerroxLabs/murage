// The header's layout ladder, as arithmetic (U0-T1).
//
// The rendered result — actual hit rectangles, actual name widths, actual
// menus at 320/390/480/640/820/1024 in both skins — is proved in a browser by
// src/e2e/chat-header.human.spec.ts. What is worth pinning here is the part a
// screenshot cannot show: that the ladder never oscillates, that a control
// which has been relocated stays relocated as the header narrows, and that
// "the name takes what is left" can never resolve to nothing.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  HEADER_HYSTERESIS_PX,
  HEADER_LAYOUTS,
  NAME_TRACK_MIN_PX,
  chatHeaderContentKey,
  firstLayoutAt,
  headerFits,
  headerRestartsOnGrowth,
  nameTrackMinimum,
} from "./chat-header-layout";

// W7 (TEACH-ENTRY 1.0.23 D7): the hysteresis band and the content key.
describe("W7 TEACH-ENTRY header ladder", () => {
  it("growth restarts the ladder only 16 px past the last failed fit", () => {
    const wf = 700;
    expect(HEADER_HYSTERESIS_PX).toBe(16);
    expect(headerRestartsOnGrowth(wf + 15, wf + HEADER_HYSTERESIS_PX)).toBe(false);
    expect(headerRestartsOnGrowth(wf + 16, wf + HEADER_HYSTERESIS_PX)).toBe(true);
    expect(headerRestartsOnGrowth(wf + 1, null)).toBe(true);
  });
  it("the content key changes when any part of it does", () => {
    expect(chatHeaderContentKey(["dax", "true"])).not.toBe(chatHeaderContentKey(["dax", "false"]));
    expect(chatHeaderContentKey(["a", "b"])).not.toBe(chatHeaderContentKey(["ab"]));
  });
});

describe("the widths of the drawing", () => {
  it("words everything from 1000 px of chat, turns the tools into icons under it and the settings button under 800", () => {
    const at = (width: number) => HEADER_LAYOUTS[firstLayoutAt(width)]!;
    expect(at(1232)).toMatchObject({ toolWords: true, settingsWords: true, chips: "full" });
    expect(at(1000)).toBe(at(1232));
    expect(at(999)).toMatchObject({ toolWords: false, settingsWords: true, chips: "full" });
    expect(at(800)).toBe(at(999));
    expect(at(799)).toMatchObject({ toolWords: false, settingsWords: false, chips: "full" });
  });
  it("starts at 720 px with every control still in the row", () => {
    expect(HEADER_LAYOUTS[firstLayoutAt(720)]).toMatchObject({ toolsInMenu: false, phone: false, chips: "full" });
  });
  it("tries the richest first while the width is not known", () => {
    expect(firstLayoutAt(0)).toBe(0);
  });
});

describe("the ladder only ever gets leaner", () => {
  it("never gives a folded word or a moved control its place back", () => {
    // Two candidates that both "fit" at the same width is how a measuring
    // layout ends up flipping between them forever. Monotonic steps make that
    // impossible: each step is strictly leaner than the one before it.
    const chips = { full: 0, titled: 1, compact: 2 };
    const folds = (layout: (typeof HEADER_LAYOUTS)[number]) => [chips[layout.chips], Number(!layout.toolWords), Number(!layout.settingsWords), Number(layout.toolsInMenu), Number(layout.phone)];
    for (let index = 1; index < HEADER_LAYOUTS.length; index++) {
      const before = folds(HEADER_LAYOUTS[index - 1]!), now = folds(HEADER_LAYOUTS[index]!);
      now.forEach((value, at) => expect(value, `step ${index}`).toBeGreaterThanOrEqual(before[at]!));
      expect(now, `step ${index} is identical to the one before it`).not.toEqual(before);
    }
  });
  it("starts with everything worded in the row and ends with the phone form", () => {
    expect(HEADER_LAYOUTS[0]).toEqual({ chips: "full", toolWords: true, settingsWords: true, toolsInMenu: false, phone: false });
    expect(HEADER_LAYOUTS.at(-1)).toEqual({ chips: "compact", toolWords: false, settingsWords: false, toolsInMenu: true, phone: true });
  });
  it("moves the tools into the menu only after every word has folded", () => {
    for (const layout of HEADER_LAYOUTS) if (layout.toolsInMenu) expect(layout).toMatchObject({ toolWords: false, settingsWords: false });
  });
});

describe("what each step folds", () => {
  it("is the layout's decision alone: no CSS breakpoint folds a control away on the side", () => {
    // Every fold in the header answers to the layout's stamp
    // (`data-chat-header-chips`) or to a relocation, never to a container
    // width of its own. Otherwise a control could vanish from the header
    // AND never appear in the menu — simply gone.
    const header = readFileSync(new URL("../components/ChatHeader.tsx", import.meta.url), "utf8");
    const launcher = readFileSync(new URL("../components/MemoryLauncher.tsx", import.meta.url), "utf8");
    const chips = readFileSync(new URL("./compact-chip.ts", import.meta.url), "utf8");
    for (const source of [header, launcher, chips]) {
      expect(source).not.toMatch(/@max-\w+\/chathead/);
      expect(source).not.toMatch(/@container/);
    }
    expect(header).toContain('data-chat-header-chips={phone ? "compact" : layout.chips}');
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toContain('@custom-variant chip-fold (&:where([data-chat-header-chips="compact"] *));');
    expect(css).toContain(
      '@custom-variant chip-trim (&:where([data-chat-header-chips="titled"] *, [data-chat-header-chips="compact"] *));',
    );
  });
});

describe("the bot name always keeps a usable track", () => {
  it("guarantees a long name its first 96 px, and a short one its own width", () => {
    expect(nameTrackMinimum(1000)).toBe(NAME_TRACK_MIN_PX);
    // "Bot" does not get 96px of guaranteed track; it gets its own 30px, and
    // the controls keep the rest.
    expect(nameTrackMinimum(30)).toBe(30);
  });

  it("rejects the layout that was shipped: a 0px name in a 390px column", () => {
    expect(headerFits({ width: 390, overflow: 0, nameWidth: 0, nameNatural: 220 })).toBe(false);
  });

  it("rejects a layout whose controls escape the header", () => {
    expect(headerFits({ width: 390, overflow: 42, nameWidth: 200, nameNatural: 220 })).toBe(false);
  });

  it("accepts a layout that leaves the name its track and stays inside the header", () => {
    expect(headerFits({ width: 390, overflow: 0, nameWidth: 98, nameNatural: 220 })).toBe(true);
    // Sub-pixel layout rounding is not a failure; half a pixel of tolerance
    // on the track and one pixel on the overflow.
    expect(headerFits({ width: 390, overflow: 1, nameWidth: 95.6, nameNatural: 220 })).toBe(true);
    expect(headerFits({ width: 390, overflow: 1, nameWidth: 95.4, nameNatural: 220 })).toBe(false);
  });

  it("accepts a short name at its natural width even in a narrow header", () => {
    expect(headerFits({ width: 320, overflow: 0, nameWidth: 30, nameNatural: 30 })).toBe(true);
  });
});

// Windows customer pass, 0.1.60 (D10): the name was left at "E" beside a long
// conversation title. The ladder is keyed on what it knows to change; the
// name's own width is watched as well, so an unkeyed change still steps it.
describe("the name is watched, not only the header", () => {
  it("re-runs the fit when the name narrows", () => {
    const hook = readFileSync(new URL("./chat-header-layout.ts", import.meta.url), "utf8");
    expect(hook).toMatch(/querySelector<HTMLElement>\("\[data-chat-header-name\]"\)[\s\S]{0,200}new ResizeObserver[\s\S]{0,200}headerFits\(measureHeader\(header\)\)/);
    expect(hook).toMatch(/\[headerRef, index, width, contentKey, fontsTick, nameTick, hidePayer\]/);
  });
});
