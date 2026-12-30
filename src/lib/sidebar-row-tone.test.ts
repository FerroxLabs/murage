import { describe, expect, it } from "vitest";

import { sidebarMarkLabel, sidebarMarkNameClass } from "./sidebar-attention";
import { sidebarRowTone } from "./sidebar-row-tone";

describe("sidebar selected row", () => {
  it.each([false, true])("only leaders and the Chief have role rims, selected=%s", selected => {
    const ordinary = sidebarRowTone(selected);
    expect(sidebarRowTone(selected, "member")).toBe(ordinary);
    expect(sidebarRowTone(selected, "individual")).toBe(ordinary);
    expect(sidebarRowTone(selected, "leader")).toContain("sb-lead");
    expect(sidebarRowTone(selected, "chief")).toContain("sb-gold");
    for (const role of ["member", "leader", "chief"] as const) {
      expect(sidebarRowTone(selected, role).includes("sb-current")).toBe(selected);
    }
  });

  it("never wears a colour that means something needs the person, or the unread colour", () => {
    for (const tone of [sidebarRowTone(true), sidebarRowTone(false)]) expect(tone).not.toMatch(/warning|accent|--need/);
  });

  it("leaves a row at rest unmarked", () => {
    expect(sidebarRowTone(false)).not.toContain("--sel");
    expect(sidebarRowTone(false)).toBe("hover:bg-[var(--tile)]");
  });

  it("keeps waiting distinguishable by more than its colour", () => {
    const waiting = { kind: "waiting", count: 1 } as const;
    expect(sidebarMarkLabel(waiting), "it says so out loud").toBe("Waiting for you");
    expect(sidebarMarkNameClass(waiting)).toContain("font-medium");
    expect(sidebarMarkLabel({ kind: "none" })).toBe("");
  });
});
