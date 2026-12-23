// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LF01 owner gate, room half (DESIGN-OWNERGATE-1026, MAIN-RULING n4:24996 (1): the existing line memoryRecall.murageNotStarted, all 8
// languages, through the existing row). The owner's room send refused at SR09's fence is stored as Murage's own failure row: kind activity,
// tool { name: the not-started line, ok: false, errorDetails: MEMORY_CONTEXT_REVOKED }, no member (server/index.ts murageFailureLine
// startCode branch and the room op catch; the stored line is asserted on the booted server, c11-refused-resend-api.test.ts fencedOwnerSend
// A1). In the room transcript (GroupView Transcript) every failed activity row is MurageMessageRow (isErrorActivity, GroupView.tsx:454),
// shown with Tool calls OFF; it printed tool.name raw, so a German owner read English. Here it reads in the app's language.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale, t } from "@/lib/i18n";
import { Transcript } from "./GroupView";
const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [], bots: [], focusMessage: null } as any, dispatch: vi.fn(), api: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
const member: any = { id: "member", name: "Nova", threadId: "member-thread", modelSelection: { instanceId: "fixture", model: "fixture" } };
const group: any = { id: "room", name: "Fenced", threadId: "room-thread", memberIds: [member.id], messages: [] };
const LINE = "Murage couldn't start this reply. Send it again.";
const owner = { id: "owner", role: "user", kind: "text", text: "Owner message at the fence", at: 1 };
// the row exactly as the server stores it for the owner's fenced room send
const fencedRow = { id: "fenced", role: "bot", kind: "activity", murageLine: true, at: 2, tool: { name: LINE, ok: false, errorDetails: "MEMORY_CONTEXT_REVOKED" } };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); await setLocale("en"); });

it.each(["en", "de", "ja"])("LF01 room: the owner's fenced send shows the not-started line in the app's language with Tool calls off (%s)", async language => {
  expect(await setLocale(language)).toBe(language);
  const messages = [owner, fencedRow];
  mount(h(Transcript, { group, members: [member], messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  const rows = [...document.querySelectorAll('[data-testid="murage-row"]')].map(row => row.textContent ?? "");
  expect(rows, document.body.innerHTML).toEqual([`Murage${t("memoryRecall.murageNotStarted")}`]);
  if (language !== "en") expect(rows[0]).not.toContain(LINE);
});

// H204p (SEAN-YES :33222): the restart line of an Antigravity or BoxAgent fence (server/index.ts ownerFencedLine) reads in the app's language too.
const RESTART_LINE = "Murage couldn't start this reply. Restart Murage, then send it again.";
it.each(["en", "de", "ja"])("H204p room: the restart line of a fenced send reads in the app's language (%s)", async language => {
  expect(await setLocale(language)).toBe(language);
  const messages = [owner, { ...fencedRow, tool: { ...fencedRow.tool, name: RESTART_LINE } }];
  mount(h(Transcript, { group, members: [member], messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  const rows = [...document.querySelectorAll('[data-testid="murage-row"]')].map(row => row.textContent ?? "");
  expect(rows, document.body.innerHTML).toEqual([`Murage${t("memoryRecall.murageRestartToSend")}`]);
  if (language === "en") expect(rows[0]).toBe(`Murage${RESTART_LINE}`);
  else expect(rows[0]).not.toContain(RESTART_LINE);
});
