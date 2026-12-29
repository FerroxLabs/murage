import { describe, expect, it } from "vitest";

import { sidebarMarkLabel, sidebarMarkNameClass } from "./sidebar-attention";
import { SIDEBAR_SELECTED_ROW, sidebarRowTone } from "./sidebar-row-tone";

const classes = (value: string) => value.split(/\s+/).filter(Boolean);

// 1.0.28 design lock: "you are here" is one neutral fill with a neutral inset line, on every kind of row. It took over
// from the gold edge, which shared its colour with "waiting for you".
describe("sidebar selected row", () => {
  it("marks the open row with the neutral fill and a line inside the box, so nothing shifts", () => {
    expect(classes(SIDEBAR_SELECTED_ROW)).toEqual(["bg-[var(--sel)]", "shadow-[inset_0_0_0_1px_var(--sel-line)]"]);
    expect(sidebarRowTone(true)).toBe(SIDEBAR_SELECTED_ROW);
  });

  it("never wears a colour that means something needs the person, or the unread colour", () => {
    for (const tone of [sidebarRowTone(true), sidebarRowTone(false)]) expect(tone).not.toMatch(/warning|accent|--need/);
  });

  it("leaves a row at rest unmarked", () => {
    expect(sidebarRowTone(false)).not.toContain("--sel");
  });

  it("keeps waiting distinguishable by more than its colour", () => {
    const waiting = { kind: "waiting", count: 1 } as const;
    expect(sidebarMarkLabel(waiting), "it says so out loud").toBe("Waiting for you");
    expect(sidebarMarkNameClass(waiting)).toContain("font-medium");
    expect(sidebarMarkLabel({ kind: "none" })).toBe("");
  });
});
