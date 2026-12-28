import katex from "katex";
import { describe, expect, it, vi } from "vitest";
import { katexOptions } from "./ChatMath";

const draw = (tex: string, display = true) => katex.renderToString(tex, katexOptions(display));

describe("math in a chat bubble", () => {
  it("draws letters KaTeX has no metrics for instead of refusing the formula", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const tex of ["\\text{Straße é}", "\\text{中文}", "x + \\text{😀}", "\\text{10 €}"]) expect(draw(tex, false)).toContain("<math");
    } finally { warn.mockRestore(); }
  });
  it("draws aligned rows, with or without a trailing line break", () => {
    for (const env of ["align", "aligned", "gather"]) {
      expect(draw(`\\begin{${env}}a&=b\\\\c&=d\\end{${env}}`.replaceAll("&", env === "gather" ? "" : "&"))).toContain("katex-display");
      expect(draw(`\\begin{${env}}a\\\\b\\\\\\end{${env}}`)).toContain("katex-display");
    }
  });
  it("still refuses links and html, runaway macros and bad TeX", () => {
    expect(draw("\\href{https://example.invalid}{x}")).not.toContain("<a ");
    expect(draw("\\htmlClass{evil}{x}")).not.toContain('class="evil');
    expect(() => draw("\\def\\a{\\a\\a}\\a")).toThrow();
    expect(() => draw("\\frac{a}{")).toThrow();
    expect(draw("\\rule{10000em}{1em}")).not.toContain("10000em;");
  });
});
