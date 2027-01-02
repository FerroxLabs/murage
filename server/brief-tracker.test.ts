// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openSqlite } from "./sqlite-open.ts";
import { BriefTracker, parseAnswers, type BriefCard } from "./brief-tracker.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const cards: BriefCard[] = ["permit", "lease", "repair", "delivery"].map((id, i) => ({
  id, code: String(i + 1), title: id, names: [id + " office"], facts: "Record found", grade: "verified", checked: "ledger",
  recommendation: "Check today because the office closes soon.", ...(i === 3 ? { handle: "Draft a reply only" } : {}),
}));
const prompt = `Morning brief answers
Build: today

DONE
- 1. permit [permit]

DROP IT
- 2. lease [lease]

CARRY OVER
- 3. repair [repair]

HANDLE IT
- 4. delivery [delivery]
  Note: “Send” [only] 🌱

Log every answer first. Then do only what is under HANDLE IT, using the saved cards for this build. If a card has a note, show me the new version before anything goes out. If anything changed since the page was built, stop and tell me. Report back by number.`;

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "paper-"));
  dirs.push(dir);
  const tracker = new BriefTracker(dir, "first");
  tracker.save("today", { cards }, tracker.revision());
  return { dir, tracker };
}

it("4–9 logs all answers before handing back saved cards once, across restart and renamed repeats", () => {
  const { dir, tracker } = fresh();
  expect(parseAnswers(prompt).items[3].note).toBe("“Send” [only] 🌱");
  const first = tracker.answers(prompt.replace("4. delivery", "4. different words"));
  expect(first.items[3].card.handle).toBe("Draft a reply only");
  expect(first.items[3].card.title).toBe("delivery");
  tracker.close();
  const next = new BriefTracker(dir, "first");
  expect(next.answers(prompt)).toEqual({ build: "today", replay: true, items: [],
    skipped: cards.map(c => c.code + ". Already answered. Skipped.") });
  expect(next.closed().map(row => row.id).sort()).toEqual(["lease", "permit"]);
  expect(next.open().map(row => row.status).sort()).toEqual(["open", "with_bot"]);
  expect(next.check(cards).cards.map(c => c.id)).toEqual(["repair"]);
  expect(next.check([{ ...cards[0], title: "Reworded", id: "another" }]).warnings).toHaveLength(1);
  next.close();
  const db = openSqlite(join(dir, "morning-brief.db"));
  expect(() => db.exec("DELETE FROM events")).toThrow(/history/);
  expect(() => db.exec("UPDATE events SET note='changed'")).toThrow(/history/);
  db.close();
});

it("carries unanswered items, accepts partial, rejects unknown and stale builds, and isolates bots", () => {
  const { dir, tracker } = fresh();
  const other = new BriefTracker(dir, "second");
  expect(() => other.answers(prompt)).toThrow();
  expect(other.open()).toEqual([]);
  other.close();
  for (const invalid of [prompt.replace("[delivery]", "[unknown]"), prompt.replace("- 3. repair [repair]", "- 3. repair"),
    prompt.replace("DONE", "DONE\nmalformed"), prompt.replace("[permit]", "[lease]"), prompt.replace("DONE", "HANDLE IT")]) {
    expect(() => tracker.answers(invalid)).toThrow();
    expect(tracker.closed()).toEqual([]);
  }
  expect(tracker.check([]).cards.map(c => c.id).sort()).toEqual(cards.map(c => c.id).sort());
  const partial = prompt.replace("- 3. repair [repair]", "").replace("- 1. permit [permit]", "").replace("- 2. lease [lease]", "").replace("HANDLE IT", "CARRY OVER");
  expect(tracker.answers(partial).items.map(i => i.id)).toEqual(["delivery"]);
  expect(tracker.open()).toHaveLength(4);
  const rev = tracker.revision();
  tracker.save("tomorrow", { cards }, rev);
  expect(() => tracker.save("raced", { cards }, rev)).toThrow();
  expect(() => tracker.answers(prompt)).toThrow();
  tracker.close();
});

it("records a paper-only preference once and rejects unrecognized feedback", () => {
  const { dir, tracker } = fresh();
  const feedback = prompt.slice(0, prompt.indexOf("DONE")) + "ABOUT MY PAPER\n- MORE [ceramics]\n- LESS [wool]\n- NEVER glossy glaze\n\n" + prompt.slice(prompt.indexOf("Log every"));
  expect(() => tracker.answers(feedback.replace("MORE", "MAYBE"))).toThrow();
  expect(() => tracker.answers(feedback)).not.toThrow();
  tracker.close();
  const after = new BriefTracker(dir, "first");
  expect(after.preferences()).toEqual({ ceramics: 1, wool: -1, never: ["glossy glaze"] });
  expect(after.answers(feedback).replay).toBe(true);
  after.close();
});

it("rejects obsolete action text after a new decision and requires a reason to reopen", () => {
  const { tracker } = fresh();
  try {
    tracker.set("delivery","done","Owner settled","owner");
    expect(() => tracker.set("delivery","open","","owner")).toThrow();
    tracker.set("delivery","open","New delivery date","verified");
    expect(tracker.check(cards).cards.find(c => c.id === "delivery")?.facts).toMatch(/done \d{4}-\d\d-\d\d.*New delivery date/);
    expect(() => tracker.answers(prompt)).toThrow();
  } finally { tracker.close(); }
});

it("paper-only feedback leaves the same build's card decisions available once", () => {
  const { tracker } = fresh();
  try {
    const feedback = prompt.slice(0, prompt.indexOf("DONE")) + "ABOUT MY PAPER\n- NEVER glossy glaze\n\n" + prompt.slice(prompt.indexOf("Log every"));
    tracker.answers(feedback);
    expect(tracker.answers(prompt).items[3]?.status).toBe("with_bot");
    expect(tracker.answers(prompt).replay).toBe(true);
  } finally { tracker.close(); }
});
