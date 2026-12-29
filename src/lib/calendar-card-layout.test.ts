import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { CALENDAR_STATUS_DOT, CALENDAR_STATUS_SPOKEN, calendarCardLayout, calendarStatusTone } from "./calendar-card-layout";

const HOUR = 64;

describe("a calendar card fits its height (upstream f0a2f45ae)", () => {
  it("gives a 30-minute routine one line, an hour two, and a quarter hour the title alone", () => {
    expect(calendarCardLayout((30 / 60) * HOUR)).toBe("compact");
    expect(calendarCardLayout(HOUR)).toBe("roomy");
    expect(calendarCardLayout(16)).toBe("tiny");
  });

  it("a one-line or title-only card keeps the run's state as a dot, where the roomy card shows the face", () => {
    expect(calendarStatusTone("running")).toBe("working");
    expect(calendarStatusTone("waiting")).toBe("attention");
    expect(calendarStatusTone("needs-you")).toBe("attention");
    expect(calendarStatusTone("completed")).toBe("done");
    expect(calendarStatusTone("failed")).toBe("problem");
    expect(calendarStatusTone("missed")).toBe("problem");
    expect(calendarStatusTone("cancelled")).toBe("stopped");
    expect(calendarStatusTone("queued")).toBeNull();
    expect(calendarStatusTone(undefined)).toBeNull();
    expect(CALENDAR_STATUS_DOT.problem).toContain("bg-danger");
  });

  it("the dot is never colour alone: each state is also said in words, in every language", () => {
    const tones = ["working", "attention", "done", "problem", "stopped"] as const;
    for (const tone of tones) expect(CALENDAR_STATUS_SPOKEN[tone]).toBe(`calendar.status.${tone}`);
    for (const locale of ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
      const pack = JSON.parse(readFileSync(fileURLToPath(new URL(`../locales/${locale}.json`, import.meta.url)), "utf8")) as Record<string, string>;
      for (const tone of tones) expect(pack[`calendar.status.${tone}`], `${locale} ${tone}`).toBeTruthy();
    }
    const en = JSON.parse(readFileSync(fileURLToPath(new URL("../locales/en.json", import.meta.url)), "utf8")) as Record<string, string>;
    expect([en["calendar.status.working"], en["calendar.status.attention"], en["calendar.status.problem"]]).toEqual(["Running now", "Waiting on you", "Did not finish"]);
  });
});
