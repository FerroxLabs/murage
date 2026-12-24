// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PC06 (MAIN-RULING r246 item 1): a stopped step in "Needs you" offered Retry step, which server/project-routes.ts always refuses with
// BOARDS_REPLACED. The real rows run here against the real project route on a real store: every button a step offers is pressed.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api }));
import ProjectInboxRows from "./ProjectInboxRows";
import type { ProjectInboxRow } from "../../shared/inbox";
import { initializeProjectTables } from "../../server/project-tables.ts";
import { channelToProjectRows } from "../../server/project-settings.ts";
import { createProjectCard } from "../../server/project-cards.ts";
import { deriveGroupedDecisions } from "../../server/project-goals.ts";
import { projectCardById } from "../../server/project-records.ts";
import { handleProjectRoute } from "../../server/project-routes.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function stoppedStep(kind: string) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const db = new DatabaseSync(":memory:"); initializeProjectTables(db);
  channelToProjectRows(db, { groupId: "g", bulletin: "Rules", leadBotId: "lead", now: 1 });
  const group = { id: "g", memberIds: ["lead", "worker"], threadId: "room" };
  const made = createProjectCard(db, { groupId: "g", title: "Card", assigneeBotId: "worker", dependsOn: [], actor: { kind: "owner" }, memberIds: group.memberIds, now: 2 });
  if (!made.ok) throw new Error(made.reason);
  db.prepare("UPDATE project_work_items SET state='waiting', waiting_on=? WHERE id=?").run(JSON.stringify({ kind }), made.card.id);
  const writes: number[] = [];
  api.mockReset();
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const answer = handleProjectRoute(db, { method, path, body: init?.body ? JSON.parse(init.body) : undefined, group, query: new URLSearchParams(), now: 8, origin: "desktop" })!;
    if (method !== "GET") writes.push(answer.status);
    const body = answer.body as { reason?: string; error?: string };
    if (answer.status >= 400) throw Object.assign(new Error(body.reason ?? body.error), { status: answer.status, body });
    return body;
  });
  const decisions = deriveGroupedDecisions(db, { groupId: "g", openApprovals: [], now: 8 });
  const row = { groupId: "g", sentence: "One step is waiting", ...decisions } as unknown as ProjectInboxRow;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); db.close(); });
  await act(async () => { root.render(createElement(ProjectInboxRows, { rows: [row], onSettled: () => {}, onStale: () => {}, onOpen: () => {} })); });
  const labels = () => [...host.querySelectorAll("button")].map(button => button.textContent ?? "");
  const press = async (label: string) => { await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click(); }); };
  return { host, labels, press, writes, state: () => projectCardById(db, made.card.id)!.state };
}

it.each(["restart", "stopped", "owner"])("PC06 every button on a step waiting on %s is one the server accepts", async kind => {
  const outcomes: Record<string, unknown> = {};
  for (const label of (await stoppedStep(kind)).labels()) {
    const step = await stoppedStep(kind);
    await step.press(label);
    if (label === "Skip") await step.press("Done without review");
    outcomes[label] = { writes: step.writes, state: step.state(), alert: step.host.querySelector('[role="alert"]')?.textContent ?? null };
  }
  expect(outcomes).toEqual({
    Skip: { writes: [200], state: "done", alert: null },
    "Cancel step": { writes: [200], state: "cancelled", alert: null },
  });
});

it("PC06 the line of a step a restart stopped names no Retry", async () => {
  const step = await stoppedStep("restart");
  expect([...step.host.querySelectorAll("li p")].map(line => line.textContent)).toEqual(["Card 1: Card", "This step stopped at a restart"]);
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("PC06 %s has no Retry step label and no choice after the restart line", locale => {
  const pack = JSON.parse(readFileSync(join(process.cwd(), "src/locales", `${locale}.json`), "utf8")) as Record<string, string>;
  expect([pack["projects.inbox.retryStep"], pack["projects.inbox.restartStep"]]).toEqual([undefined, expect.not.stringMatching(/[:：]/)]);
});
