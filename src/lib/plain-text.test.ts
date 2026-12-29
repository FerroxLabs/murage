import { describe, expect, it } from "vitest";

import { plainText, plainTextClamped } from "./plain-text";

describe("plainText", () => {
  it("unwraps emphasis in a bot package description", () => {
    expect(plainText("You are **a researcher**. You help someone find sources")).toBe(
      "You are a researcher. You help someone find sources",
    );
  });

  it("unwraps every paired emphasis marker without eating the words", () => {
    expect(plainText("***all*** __of__ _these_ *and* ~~those~~ and `code`")).toBe(
      "all of these and those and code",
    );
  });

  it.each([
    ["任务*已经完成*请查收", "任务已经完成请查收"],
    ["pre*view*text", "previewtext"],
    ["*a*b", "ab"],
    ["*a*1", "a1"],
    ["*a* b", "a b"],
    ["*a*。", "a。"],
    ["_a_b", "_a_b"],
    ["a_b_", "a_b_"],
    ["_a_b_c_", "a_b_c"],
    ["𐐀_a_", "𐐀_a_"],
    ["_a_𐐀", "_a_𐐀"],
    ["a__b__c", "a__b__c"],
    ["\\*a\\*b", "*a*b"],
    ["`*a*b`", "*a*b"],
    ["**use `*a*` now**", "use *a* now"],
  ])("flattens preview emphasis in %j without changing literal markers", (input, expected) => {
    expect(plainText(input)).toBe(expected);
  });

  it("keeps link and image text and drops the target", () => {
    expect(plainText("see [the docs](https://example.com) and ![a chart](chart.png)")).toBe(
      "see the docs and a chart",
    );
  });

  it("strips line-leading furniture and folds to one line", () => {
    expect(plainText("# Title\n\n> quoted\n\n- first\n- second\n\n1. third")).toBe(
      "Title quoted first second third",
    );
  });

  it("leaves prose that merely looks like Markdown alone", () => {
    // A lone marker in ordinary text is far more common than broken emphasis,
    // so these must survive byte-for-byte.
    expect(plainText("P&L * 2 and snake_case and a_b_c")).toBe("P&L * 2 and snake_case and a_b_c");
    expect(plainText("2 * 3 * 4")).toBe("2 * 3 * 4");
  });

  it("unwraps code held by more than one backtick, and keeps a backtick that is part of the code", () => {
    expect(plainText("Run ``npm test`` now")).toBe("Run npm test now");
    expect(plainText("The mark is `` ` `` here")).toBe("The mark is ` here");
    expect(plainText("Use ``a `b` c`` and `d`")).toBe("Use a `b` c and d");
    expect(plainText("a lone ` stays")).toBe("a lone ` stays");
  });

  it("drops fenced code and horizontal rules", () => {
    expect(plainText("before\n\n```\nconst x = 1;\n```\n\n---\n\nafter")).toBe("before after");
  });

  it("is a no-op on text that was never Markdown", () => {
    const plain = "Reads your own charts and runs a pre-open watchlist brief — never trades";
    expect(plainText(plain)).toBe(plain);
  });
});

describe("plainTextClamped", () => {
  it("returns short text untouched", () => {
    expect(plainTextClamped("**short**", 40)).toBe("short");
  });

  it("clamps on a word boundary and marks the cut", () => {
    const out = plainTextClamped("one two three four five six seven eight", 20);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out).not.toMatch(/\s…$/);
    // A boundary cut must not slice a word in half.
    expect(out.slice(0, -1).trim().split(" ").at(-1)).toBe("four");
  });

  it("still clamps when there is no usable word boundary", () => {
    const out = plainTextClamped("Supercalifragilisticexpialidocious", 12);
    expect(out).toBe("Supercalifr…");
    expect(out.length).toBe(12);
  });

  it("clamps the flattened length, not the raw length", () => {
    // 16 markup chars around 9 of text: clamping before stripping would cut it.
    expect(plainTextClamped("**bold text** and `x`", 40)).toBe("bold text and x");
  });
});
