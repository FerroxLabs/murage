// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProjectTabs } from "./ProjectTabs";
import { projectWriteReason, type ProjectRead } from "@/lib/project-client";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { groups: [], bots: [] } }),
}));

const project: ProjectRead = {
  lifecycle: "open", settings: { groupId: "g", mode: "ongoing", leadBotId: "a", parts: {}, runState: "paused", closedAt: null, endedAt: null, revision: 1 },
  brief: null, goal: { id: "goal", title: "Finish the launch", state: "working", revision: 1 }, budgets: [],
  strip: { line: "Finch answering", needsYou: 2, usage: { workMs: 60000, input: 4, output: 6, tokensReported: true, charge: null } },
  sinceYouLeft: { messages: 0, cards: 0, decisions: 0 }, revision: 1,
};
it("retains a plain lifecycle reason for disabled writes", () => {
  expect(projectWriteReason({ ...project, settings: { ...project.settings, closedAt: 1 } })).toBe("This project is closed");
  expect(projectWriteReason({ ...project, settings: { ...project.settings, endedAt: 1 } })).toBe("This is a channel now");
  expect(projectWriteReason(null)).toBe("Project details are not available yet");
  expect(projectWriteReason({ ...project, lifecycle: "closed" })).toBe("This project is closed");
  expect(projectWriteReason({ ...project, lifecycle: "ended" })).toBe("This is a channel now");
});

it("gives a channel Chat, Files and Memory only: a project has no tabs (1.0.26)", () => {
  const html = renderToStaticMarkup(createElement(ProjectTabs, { value: "chat", onChange: vi.fn(), onSettings: vi.fn() }));
  expect(html.indexOf('>Chat<')).toBeLessThan(html.indexOf('>Files<')); expect(html).toContain("Memory");
  for (const gone of ["Board", "Overview", "Activity"]) expect(html).not.toContain(gone);
  expect(html).toContain('aria-label="Channel settings"');
});

it("uses the theme foreground for selected tabs in light and dark themes", () => {
  const html = renderToStaticMarkup(createElement(ProjectTabs, { value: "chat", onChange: vi.fn(), onSettings: vi.fn() }));
  const selected = html.match(/<button[^>]*aria-selected="true"[^>]*>/)?.[0];
  expect(selected).toContain("text-ink");
  expect(selected).not.toContain("text-accent");
});
