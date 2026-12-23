// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// FORGET FENCE, delayed D7 after Astra's BLOCK on fix/fenceg1 (_small/REVIEW-FENCEG1-ASTRA-1216.md item 6). Owners: these witnesses and the fix
// (send-delivery.ts isHelpOrResend, drafts.ts purgeFenced + clearKeptSendsForSignOut) = MC63 (cl-fencefix1); the outbox and the sign-out
// fence = their own lanes (unchanged rules). OPEN NO-OWNER: none.
// A reference-only Send again (an outbox entry with `resendNote`, stamped with its account) pressed offline before its account signed out:
//   RN-ELIGIBLE  the account signs in again: the entry is not listed and never posts (base: it is listed and allowed, so it posts)
//   RN-PURGE     the start-up clean-up past the account's sign-out fence removes it, as it removes a legacy Send again (base: it stays)
// Control in each: the same press made after the fence (RN-ELIGIBLE) and a legacy `resend` entry (RN-PURGE) keep their ordinary outcome.
import { afterEach, beforeEach, expect, it } from "vitest";
import { draftJournal, OUTBOX_KEY, resumeDrafts, setDraftSubject } from "../lib/drafts";
import { createOutbox, type OutboxEntry } from "./send-delivery";

const ACCOUNT = "fixture-account-a";
const FENCE = 1_000_000;
const press = (sendId: string, at: number, extra: Record<string, unknown> = { resendNote: "note-fixture-1" }) =>
  ({ sendId, kind: "bot" as const, botId: "blue", threadId: "main", text: "", at, attempts: 0, account: ACCOUNT, ...extra }) as OutboxEntry;
const seed = (...rows: OutboxEntry[]) => localStorage.setItem(OUTBOX_KEY, JSON.stringify(rows));
const stored = () => (JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? "[]") as OutboxEntry[]).map(entry => entry.sendId);

beforeEach(() => { localStorage.clear(); });
afterEach(() => { setDraftSubject(undefined); localStorage.clear(); });

it("RN-ELIGIBLE a reference-only Send again pressed before its account's sign-out never posts when that account signs in again", () => {
  const before = press("rn-before", FENCE - 1), after = press("rn-after", FENCE + 1);
  seed(before, after);
  // the account is signed in again; the sign-out fence admits only presses made after it (drafts.ts keptSendAllowed)
  const outbox = createOutbox(localStorage, draftJournal, () => ACCOUNT, { allowed: (_account, at) => at > FENCE, changed: () => {}, lock: async run => run() });
  const result = { listed: outbox.list().map(entry => entry.sendId), before: outbox.allowed(before), after: outbox.allowed(after) };
  expect(result).toEqual({ listed: ["rn-after"], before: false, after: true });
});

it("RN-PURGE the start-up clean-up past the sign-out fence removes a reference-only Send again, as it removes a legacy one", async () => {
  localStorage.setItem("murage-draft-signed-out-at", JSON.stringify({ [ACCOUNT]: FENCE }));
  seed(press("rn-note", FENCE - 1), press("rn-legacy", FENCE - 1, { resend: true }), press("rn-plain", FENCE - 1, {}));
  setDraftSubject(ACCOUNT);
  resumeDrafts();
  await expect.poll(() => stored().includes("rn-legacy"), { timeout: 2_000 }).toBe(false);
  // an ordinary send of the account is not a Send again: the fence leaves it to its own rules
  expect(stored()).toEqual(["rn-plain"]);
});
