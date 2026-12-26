// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { redactSecretsInText } from "../shared/redact.ts";
import { lineStanding, ownWords, someoneElsesLine, type LineFacts } from "./press-origin.ts";
import type { Message } from "./store.ts";

const KEYLIKE = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
const line = (marks: Partial<Message>): Message => ({ id: "m1", at: 1, role: "user", kind: "text", text: "do the thing", ...marks });
const desktop: LineFacts = { guest: false, cloudHome: false }, home: LineFacts = { guest: false, cloudHome: true };
const hook = { kind: "webhook", webhookId: "h" } as const;

it("names whose line it is from the line's marks", () => {
  const whose = (marks: Partial<Message>, facts = desktop) => someoneElsesLine(line(marks), facts);
  expect([whose({ automation: hook }), whose({ automation: { kind: "webhook" } }), whose({ automation: { kind: "message" } })]).toEqual(["outside", "outside", "outside"]);
  expect([whose({ origin: "unproven" }), whose({ origin: "unproven", via: "share" }), whose({ via: "ask-intent" }), whose({}, { ...desktop, guest: true })]).toEqual(["person", "person", "person", "person"]);
  for (const marks of [{}, { origin: "desktop" }, { origin: "companion" }, ...(["schedule", "manual", "channel", "ask", "delegation", "card", "room"] as const).map(kind => ({ automation: { kind } }))] as Partial<Message>[]) expect(whose(marks), JSON.stringify(marks)).toBeUndefined();
});

it("a Cloud home leaves an unproven line as it is, and only that", () => {
  expect(someoneElsesLine(line({ origin: "unproven" }), home)).toBeUndefined();
  expect(lineStanding(line({ origin: "unproven" }), "do the thing", "desktop", home)).toEqual({ low: false, outside: false, origin: "desktop" });
  expect([someoneElsesLine(line({ automation: hook }), home), someoneElsesLine(line({ origin: "unproven", via: "share" }), home), someoneElsesLine(line({}), { ...home, guest: true })]).toEqual(["outside", "person", "person"]);
});

it("lowers a line's own words run again, and leaves changed words to the presser", () => {
  expect(lineStanding(line({ automation: hook, automated: true }), " do the thing ", "desktop", desktop)).toEqual({ low: true, outside: true, origin: "unproven" });
  expect(lineStanding(line({ automation: hook }), "do the thing", "unproven", desktop)).toEqual({ low: true, outside: true, origin: "unproven" });
  expect(lineStanding(line({ origin: "unproven" }), "do the thing", "companion", desktop)).toEqual({ low: true, outside: false, origin: "unproven" });
  expect(lineStanding(line({ automation: hook }), "do another thing", "desktop", desktop)).toEqual({ low: false, outside: false, origin: "desktop" });
  expect(lineStanding(line({}), "do the thing", "unproven", desktop)).toEqual({ low: false, outside: false, origin: "unproven" });
});

it("reads a line's masked words as its own words", () => {
  const text = `use ${KEYLIKE} now`, masked = redactSecretsInText(text);
  expect(masked).not.toBe(text);
  expect([ownWords(line({ text }), text), ownWords(line({ text }), masked), ownWords(line({ text }), "use it now"), ownWords(line({ text }), "«redacted»")]).toEqual([true, true, false, false]);
});
