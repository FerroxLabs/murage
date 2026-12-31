// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { database } from "../database.ts";
import type { SendTurnInput } from "../contracts.ts";
import { FluxMemoryCapture } from "../flux-memory-capture.ts";

export const extension = { browser: { command: process.execPath, args: ["browser-proxy.js"], env: { MURAGE_BROWSER_TRANSPORT: "extension" } } };
export function dispatch(id: string, extra: Partial<SendTurnInput>, notice = (_id: string) => {}) {
  const deps = {
    database, notice, key: () => null, threadCaptures: () => true, userText: () => "hi", asksFirst: () => false,
    ledger: { noteUsed: () => null, keyOff: () => false, setKeyOff() {}, accepted() {}, threadForgotten() {}, spaceGone() {}, limit() {} },
  };
  const turn = { threadId: id, ...extra };
  new FluxMemoryCapture(deps).begin(turn);
  return turn;
}
