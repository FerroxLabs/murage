// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted, NOT-APPLICABLE row: bot settings "App access and approvals". A failed
// "Give these apps" shows "Could not give these apps. Refresh and try again." (BotAccessSettings.tsx:45) or the server's own
// "... Refresh and try again." line. That line names a control that exists: the same alert carries a Refresh button, and it
// reads the access view again and clears the line. No copy change needed; this pins that the control stays beside the line.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api }));

import { CONNECTED_APP_TOOLS } from "../../shared/bot-access";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { BotAccessSettings, type AccessView } from "./BotAccessSettings";

const catalog = CONNECTED_APP_TOOLS.map(entry => ({ ...entry }));
const accounts = [{ toolkit: "gmail", accountId: "ca_fixture_a", label: "Work mail" }];
const policy = { revision: 3, roleBinding: "x", mode: "unrestricted" as const, allowWrites: true, grants: [], requests: [] };
const copyFrom = { creatorId: "c1", creatorName: "Creator", replaces: false, available: true as const, sourceDigest: "digest-1", unrestricted: false, allowWrites: false, grants: [{ toolkit: "gmail", accountId: "ca_fixture_a", tools: ["GMAIL_FETCH_EMAILS"] }], noLimits: false, draftOnly: false };
const view = (): AccessView => ({ enabled: false, policy, catalog, accounts, pending: [], copyFrom });
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); });
afterEach(() => clean());

const flush = async () => { for (let i = 0; i < 10; i++) await settle(); };
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await flush(); };
function button(root: HTMLElement, label: string, within: ParentNode = root) {
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

const ROWS = [
  { site: "BotAccessSettings.tsx:45 (a refusal that is not an Error)", refusal: "refused", line: "Could not give these apps. Refresh and try again." },
  { site: "server copy-from refusal (an Error with the server's line)", refusal: new Error("That account is no longer connected. Refresh and try again."), line: "That account is no longer connected. Refresh and try again." },
];
for (const row of ROWS) it(`${row.site}: the line sits beside a Refresh that reads the access again and clears it`, async () => {
  let gets = 0;
  api.mockImplementation(async (_url: string, init?: { method?: string }) => {
    if (init?.method === "PUT") throw row.refusal;
    gets++;
    return view();
  });
  const root = mount(createElement(BotAccessSettings, { botId: `bot-${gets}-${row.line.length}` })).container;
  await flush();
  await click(button(root, "App access and approvals"));
  await click(button(root, "Give these apps"));
  const alert = [...root.querySelectorAll('[role="alert"]')].find(item => item.textContent?.includes(row.line));
  expect(alert?.textContent).toContain(row.line);
  const refresh = [...(alert?.querySelectorAll("button") ?? [])].find(item => item.textContent?.trim() === "Refresh");
  expect(refresh).toBeDefined();
  const before = gets;
  await click(refresh!);
  expect(gets).toBe(before + 1);
  expect(root.textContent).not.toContain(row.line);
});
