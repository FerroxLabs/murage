import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { notRunSentence } from "../shared/message-visibility.ts";
import { timelineEvents } from "../src/lib/taskTimeline.ts";

describe("execution timeline", () => {
  it("derives only persisted, observable events and preserves failures", () => {
    const events = timelineEvents([
      { id: "start", role: "user", kind: "text", text: "Research this", at: 1 },
      { id: "tool", role: "bot", kind: "activity", tool: { name: "browser.search", ok: true }, at: 2 },
      { id: "screen", role: "bot", kind: "screen", png: "x", at: 3 },
      { id: "failure", role: "bot", kind: "activity", tool: { name: "error: blocked", ok: false }, at: 4 },
      { id: "response", role: "bot", kind: "text", text: "I could not complete it.", at: 5 },
    ]);
    expect(events).toMatchObject([
      { kind: "task", state: "observed" },
      { label: "browser.search", kind: "tool", state: "complete" },
      { kind: "screen", state: "observed" },
      { label: "blocked", kind: "tool", state: "failed" },
      { kind: "result", state: "complete" },
    ]);
  });

  it("shows a pending activity as running until its completion patch arrives", () => {
    const start = { id: "tool", role: "bot" as const, kind: "activity" as const, tool: { name: "browser.search" }, at: 2 };
    expect(timelineEvents([start])).toMatchObject([{ label: "browser.search", state: "running" }]);
    expect(timelineEvents([{ ...start, tool: { name: "browser.search", ok: true } }])).toMatchObject([
      { label: "browser.search", state: "complete" },
    ]);
  });

  it("a step the engine never ran is observed in the chat's own words, never failed or complete", () => {
    const cut = (tool: object) => timelineEvents([{ id: "cut", role: "bot", kind: "activity", at: 2, tool: { name: "write", ok: false, notRun: true, ...tool } }]);
    expect(cut({ notRunFile: "report.md" })).toMatchObject([{ state: "observed", kind: "tool", label: "This step was cut off and not carried out: report.md. It changed nothing." }]);
    expect(cut({})).toMatchObject([{ state: "observed", label: "A step was cut off and not carried out. It changed nothing." }]);
    // The timeline's copy is the chat's own sentence (toolChip.notRun / notRunFile).
    const words = readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8");
    for (const sentence of [notRunSentence("{file}"), notRunSentence()]) expect(words).toContain(JSON.stringify(sentence));
  });

  it("1.0.18 U6 E15: a step the server marked unrecorded reads No result, never running; an unmarked open step keeps running", () => {
    const start = { id: "tool", role: "bot" as const, kind: "activity" as const, tool: { name: "browser.search" }, at: 2 };
    expect(timelineEvents([{ ...start, tool: { name: "browser.search", unrecorded: true } }])).toMatchObject([
      { label: "browser.search", state: "unrecorded" },
    ]);
    // invariant: a live row is never hidden or relabelled without the mark
    expect(timelineEvents([start])).toMatchObject([{ state: "running" }]);
    // a real outcome always wins over a stale mark
    expect(timelineEvents([{ ...start, tool: { name: "browser.search", ok: false, unrecorded: true } }])).toMatchObject([{ state: "failed" }]);
    expect(timelineEvents([{ ...start, tool: { name: "browser.search", ok: true, unrecorded: true } }])).toMatchObject([{ state: "complete" }]);
  });

  it("reads a host-stop notice as 'Stopped: why' with the neutral dot, not a failure (STOP2)", () => {
    expect(timelineEvents([
      { id: "stop", role: "bot", kind: "activity", tool: { name: "stopped: this computer was switched off for the bot", ok: false }, at: 2 },
    ])).toMatchObject([{ label: "Stopped: this computer was switched off for the bot", kind: "tool", state: "observed" }]);
  });

  it("does not call every later user reply a new task", () => {
    const events = timelineEvents([
      { id: "task", role: "user", kind: "text", text: "Research this", at: 1 },
      { id: "reply", role: "bot", kind: "text", text: "What should I compare?", at: 2 },
      { id: "answer", role: "user", kind: "text", text: "Price and privacy.", at: 3 },
    ]);
    expect(events.map((event) => event.label)).toEqual(["Task started", "Response recorded", "User input"]);
  });
});
