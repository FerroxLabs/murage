import { describe, expect, it } from "vitest";
import { cn } from "./cn";

describe("cn", () => {
  it("lets the later class win and keeps unrelated ones", () => {
    expect(cn("px-2 text-ink", false, "px-4")).toBe("text-ink px-4");
    expect(cn("py-1 pl-2 text-[13px] text-ink", "text-[11px]")).toBe("py-1 pl-2 text-ink text-[11px]");
  });
  it("keeps the project's own colour and size names apart", () => {
    expect(cn("text-ink-secondary", "text-[14px]", "hover:text-ink")).toBe("text-ink-secondary text-[14px] hover:text-ink");
    expect(cn("bg-control/60", "bg-raised-hover")).toBe("bg-raised-hover");
  });
  it("keeps an open queued message wrapping and a closed one on one line", () => {
    const base = "min-w-0 flex-1 text-left text-[14px]";
    expect(cn(base, "whitespace-pre-wrap break-words py-1 leading-relaxed")).toBe(`${base} whitespace-pre-wrap break-words py-1 leading-relaxed`);
    expect(cn(base, "truncate")).toBe(`${base} truncate`);
  });
});
