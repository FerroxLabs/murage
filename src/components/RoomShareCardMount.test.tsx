// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SC01 (ASTRA :21222): the mounted share card. A paired door that does not forward GET /api/room-shares/:id answers its own
// 404 ("no route: ..."); the card must not read that as a closed request. Only the server's own "no such share request" 404 shows the
// closed line. The api module is the network boundary; the card, its effect and its line are real. Owners: q1026-fix-configs1.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";

const api = vi.fn();
vi.mock("@/state/store", () => ({ api: (...args: unknown[]) => api(...args) }));

import { RoomShareCard } from "./RoomShareCard";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const mount = async (error: string) => {
  api.mockImplementation(async () => { throw Object.assign(new Error(error), { status: 404, body: { error } }); });
  await act(async () => root.render(createElement(RoomShareCard, { shareId: "s1", text: "Can Dax read this room?" })));
  await act(async () => { await Promise.resolve(); });
  expect(api).toHaveBeenCalledWith("/api/room-shares/s1");
  return host.textContent ?? "";
};

it("SC01: a door's own 404 leaves the ask text, never the closed line", async () => {
  const text = await mount("no route: GET /api/room-shares/s1");
  expect(text).toContain("Can Dax read this room?");
  expect(text).not.toContain(t("roomShare.closed"));
});

it("the server's 404 for a gone request still shows the closed line", async () => {
  expect(await mount("no such share request")).toContain(t("roomShare.closed"));
});
