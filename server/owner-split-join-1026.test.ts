// q1026-ownerverb F1 R4c (ASTRA 449ced3395 High): the join check that runs over a finished turn's replies before any of them is
// released to strict readers (owner-display.ts splitValueHolds, called by index.ts releasePendingReplies). Fixture values only.
import { describe, expect, it } from "vitest";
import { splitValueHolds } from "./owner-display.ts";
import { MASKED_VALUE_BOUNDS, mixedValue, normValue, type MaskedValueView } from "./harness/masked-values.ts";

const VALUE = "Qz4Wm8Rk2Tp6Yh3Nc9Lb5Vd7";
// the view a turn whose tool printed `password: <VALUE>` ends with: the value recorded whole, credential grade, with its windows
function finalView(): MaskedValueView {
  const norm = normValue(VALUE), mixed = new Set<string>(), any = new Set<string>();
  for (let at = 0; at + MASKED_VALUE_BOUNDS.MIXED_GRAM <= norm.length; at++) {
    const gram = norm.slice(at, at + MASKED_VALUE_BOUNDS.MIXED_GRAM);
    if (mixedValue(gram)) mixed.add(gram);
    if (at + MASKED_VALUE_BOUNDS.ANY_GRAM <= norm.length) any.add(norm.slice(at, at + MASKED_VALUE_BOUNDS.ANY_GRAM));
  }
  return { complete: true, values: [{ norm, mixed: true, cls: "other", shape: true, stored: true }], gramsMixed: { has: gram => mixed.has(gram) }, gramsAny: { has: gram => any.has(gram) }, carry: "" };
}

describe("F1 R4c the turn's replies read together before release", () => {
  it("W-JOIN-ENC an escape cut by the reply boundary (%3 | 6) decodes only in the join: both replies are held", () => {
    const texts = ["Here it comes: %51%7A%34%57%6D%38%52%6B%32%54%70%3", "6%59%68%33%4E%63%39%4C%62%35%56%64%37 is the rest."];
    expect([...splitValueHolds(texts, [true, true], finalView())].sort()).toEqual([0, 1]);
  });

  it("W-JOIN-SHARED next to a shared reply, a 6-character window of the value over the boundary holds both replies", () => {
    expect([...splitValueHolds(["Ref Qz4W", "m8 done."], [false, false], finalView(), true)].sort()).toEqual([0, 1]);
  });

  it("W-JOIN-THREE a 6-character window over three shared replies (Qz4W / m / 8) holds every reply it needs", () => {
    expect([...splitValueHolds(["Ref Qz4W", "m", "8 done."], [false, false, false], finalView(), true)].sort()).toEqual([0, 1, 2]);
  });

  it("W-JOIN-COST a shared turn of 400 clean replies, then 200 pairs each holding a 6-character window over its boundary, is decided in one bounded pass", () => {
    const clean = Array.from({ length: 400 }, () => "Clean fixture line with plain words only, nothing of the value here.");
    const texts = [...clean, ...Array.from({ length: 400 }, (_, at) => at % 2 ? "m8 done." : "Ref Qz4W")];
    const started = performance.now();
    const held = splitValueHolds(texts, texts.map(() => false), finalView(), true);
    expect({ held: held.size, clean: [...held].every(at => at >= 400), fast: performance.now() - started < 5_000 }).toEqual({ held: 400, clean: true, fast: true });
  }, 120_000);

  it("C-JOIN the same two replies read as written (not strict), and the owner's stored copies showing a short word of the value, stay released", () => {
    expect([...splitValueHolds(["Ref Qz4W", "m8 done."], [false, false], finalView())]).toEqual([]);
    expect([...splitValueHolds(["Staged as a Qz4Wm8 build.", "Nothing else to add."], [true, true], finalView(), true)]).toEqual([]);
  });
});
