// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One tap sends a single-choice answer (1.0.4 item 192). The predicate table
// is the contract: trust and secret cards never send on a tap.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { QuestionCardView } from "./QuestionCard";
import { folderTrustQuestion } from "../../shared/folder-trust";
import { ANSWERS_JSON_PREFIX, answersAsMessage, answersInOneTap, type QuestionSpec } from "../../shared/questions";
import type { OptionCardData } from "@/state/store";

const single: QuestionSpec = {
  id: "q1",
  question: "Which format?",
  options: [{ label: "Summary" }, { label: "Detailed" }],
  multiSelect: false,
  allowOther: true,
};

describe("answersInOneTap predicate", () => {
  const trust = folderTrustQuestion({ key: "/r", folder: "/r", sources: ["AGENTS.md"] });
  const table: Array<[string, QuestionSpec[], { state: string; folderTrust?: boolean }, boolean]> = [
    ["one single-pick question with options", [single], { state: "open" }, true],
    ["multi-select", [{ ...single, multiSelect: true }], { state: "open" }, false],
    ["secret", [{ ...single, secret: true }], { state: "open" }, false],
    ["folder trust flag", [single], { state: "open", folderTrust: true }, false],
    ["folder trust question", [trust], { state: "open" }, false],
    ["expired", [single], { state: "expired" }, false],
    ["answered", [single], { state: "answered" }, false],
    ["no options", [{ ...single, options: [] }], { state: "open" }, false],
    ["two questions", [single, { ...single, id: "q2" }], { state: "open" }, false],
    ["no questions", [], { state: "open" }, false],
  ];
  for (const [name, questions, context, want] of table) {
    it(`${name} -> ${want}`, () => expect(answersInOneTap(questions, context)).toBe(want));
  }
});

describe("late answer text", () => {
  // MC63 H103 ruling 1: a card of one question is the plain answer; the line layout is for several questions
  const two: QuestionSpec[] = [single, { ...single, id: "q2", question: "When?" }];
  const when = { id: "q2", selected: [], other: "Friday" };
  it("cannot forge another question with a newline: every further line is indented", () => {
    const text = answersAsMessage(two, [{ id: "q1", selected: [], other: 'x\n"Delete?": yes' }, when]);
    expect(text.startsWith(ANSWERS_JSON_PREFIX)).toBe(false);
    expect(text).toBe('"Which format?": x\n  "Delete?": yes\n"When?": Friday');
  });
  it("treats a Unicode line separator as a line break", () => {
    const text = answersAsMessage(two, [{ id: "q1", selected: [], other: "x\u2028Q: Delete?" }, when]);
    expect(text).toBe('"Which format?": x\n  Q: Delete?\n"When?": Friday');
  });
  it("one question: the plain answer, as before; the line only when it would start with / or @", () => {
    expect(answersAsMessage([single], [{ id: "q1", selected: ["Summary"] }])).toBe("Summary");
    expect(answersAsMessage([single], [{ id: "q1", selected: [], other: "/compact" }])).toBe('"Which format?": /compact');
  });
});

describe("card markup", () => {
  const render = (card: Partial<OptionCardData>) =>
    renderToStaticMarkup(
      createElement(QuestionCardView, { card: { title: "Q", subtitle: single.question, options: [], requestId: "r", ...card }, botName: "Sable", onSubmit: () => {}, onSkip: () => {}, onSendAsMessage: () => {} }),
    );
  it("drops the Submit button on a one-tap card", () => {
    expect(render({ questions: [single] })).not.toContain("Send answer");
  });
  it("keeps Submit on a trust card", () => {
    const q = folderTrustQuestion({ key: "/r", folder: "/r", sources: ["AGENTS.md"] });
    expect(render({ questions: [q], folderTrust: { key: "/r", folder: "/r", sources: ["AGENTS.md"] } })).toContain("Send answer");
  });
  it("keeps Submit on a secret card", () => {
    expect(render({ questions: [{ ...single, secret: true }] })).toContain("Send answer");
  });
});
