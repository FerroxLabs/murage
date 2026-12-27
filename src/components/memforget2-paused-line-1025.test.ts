// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING 2026-11-28T22:44:58Z (q1025-memforget2): Pause stops NEW recall and new memory blocks from that moment; what an engine session
// was already told stays part of that conversation (no session reset). "The Settings line says so plainly: 'Memory is paused for new messages.'"
// The Memory settings page is rendered with a paused status: its overview line (memoryModeDescription -> settingsDescription) and the mode
// card's sentence (modeSentence) both say it, and memory on still reads as before. The status carries capture/recall/storedMode computed by
// the same predicates /api/memory/status uses (server/memory/settings.ts:441, capture-gate.ts), so a real pause (capture still on) is the row
// that matters; the capture-unknown row (an older status without those fields) must say it too.
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MemorySectionContent } from "./MemorySection";
import { memoryModeDescription } from "./MemorySettings";
import { initialContext } from "../../shared/upgrade-machine.mjs";
import type { MemoryLearning } from "@/lib/memory-learning";
import { memoryCaptures, memoryRecalls } from "../../server/memory/capture-gate";

const learning: MemoryLearning = {
  revision: 1,
  settings: { version: 3, automaticFacts: true, automaticProcedures: true, reviewMode: false, perCallOutputTokens: { extraction: 2000, grounding: 64, reflection: 8000 }, ceiling: { input: 100_000_000, output: 15_000_000 }, callsPerMinute: 6, learnFrom: { chats: true, channels: true }, botsPaused: [] },
  connection: { instanceId: "@murage/flux-fast", source: "default", label: "Flux Router · Fast" }, defaultOn: true,
  ceiling: { month: "2026-11", input: 100_000_000, output: 15_000_000, inputUsed: 0, outputUsed: 0, paused: false },
};

function props(mode: "active" | "paused", served = true) {
  const live = served ? { held: false, capture: memoryCaptures(mode, null) ? "on" as const : "off" as const, recall: memoryRecalls(mode, null) ? "on" as const : "off" as const, storedMode: mode } : {};
  const status = {
    mode, ...live, learning, records: { candidate: 0, active: 2, archived: 0, superseded: 0, deleted: 0 }, semantic: { state: "ready" as const, done: 0, total: 0 },
    configuration: { extractorInstanceId: null }, extractors: [],
  };
  return {
    status, bots: [], events: [], cursor: null, filter: "", busy: false, historyBusy: false, refusals: {}, workspace: null,
    overviewMode: memoryModeDescription(initialContext("app"), status),
    onAction: vi.fn(), onFilter: vi.fn(), onMore: vi.fn(), onOpen: vi.fn(), onRefresh: vi.fn(), onOpenAdvanced: vi.fn(),
  } as Parameters<typeof MemorySectionContent>[0];
}
const page = (mode: "active" | "paused", served = true) => renderToStaticMarkup(createElement(MemorySectionContent, props(mode, served)));
function nodes(node: ReactNode): Array<Record<string, unknown>> { return Children.toArray(node).flatMap(child => isValidElement<{ children?: ReactNode }>(child) ? [child.props as Record<string, unknown>, ...nodes(child.props.children)] : []); }

it("M2 Settings line: paused memory says plainly that it is paused for new messages", () => {
  const on = page("active");
  expect(on).toContain("Capture and recall are on.");
  expect(on).not.toContain("paused for new messages");
  const paused = page("paused");
  expect(paused).toContain("Memory is paused for new messages. Your chats work as usual.");
  // paused memory notes nothing new, so the line must not say it does
  expect(paused).not.toMatch(/still noted/i);
  expect(paused).toContain("Memory is paused for new messages. What is saved stays saved.");
  const older = page("paused", false);
  expect(older).toContain("Memory is paused for new messages. Your chats work as usual.");
  expect(older).toContain("Memory is paused for new messages. What is saved stays saved.");
  // the message after pressing the Memory on switch to pause (MemorySection.tsx:117) says the same
  const memoryOn = nodes(MemorySectionContent(props("active"))).find(n => n.label === "Memory on");
  expect(memoryOn?.success).toBe("Memory is paused for new messages. What is saved stays saved.");
});
