// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H282 (WHEN "REMOVED" MAY BE SAID, designs/DESIGN-SEPUSER-1217.md SW20 rows 1, 2, 3 and 11, separation off): the real server, spawned as
// the app spawns it, with a bot's private Codex scope from the real builder. The owner deletes a conversation through the DELETE route
// while a Codex runs in that scope (a program named codex with CODEX_HOME=<scope>, engine-closed.ts homesOfProcess), so the scope stays
// owed; a second start over the same data folder runs the start-up pass, and Try again now (POST /api/deletions/retry) is pressed once
// that Codex has ended. Before one of them the scope gets a login generation, so it is no longer private: its copy stays. Murage may then say "Removed from Codex." only for what the retry proved, tells the copy that stays, and the start-up
// pass (which nobody reads) never ends a record with a copy still there.
import { afterEach, expect, it } from "vitest";
import { OID, TID } from "./testing/engine-scope-fixture.ts";
import { api, boot, cleanupWorlds, codexLine, deletedWithScope, loginGeneration, PAIR, pending, snapshot, stop, world } from "./testing/removed-truth-world.ts";
import { waitForDeletionBootPass } from "./testing/strict-fs.ts";

afterEach(cleanupWorlds);

it("SW20 row 1: Try again now with one copy staying (a login generation came after the first attempt) does not say Removed from Codex, tells the copy, touches nothing in it", async ({ signal }) => {
  const w = world();
  const first = await boot(w.home);
  const a = await deletedWithScope(first, w, "Scoped");
  await stop(first);
  const second = await boot(w.home);
  await waitForDeletionBootPass(second, signal);
  expect(pending(w.data).map((entry) => entry.id), "the start-up pass left the scope owed").toContain(a.recordId);
  await a.release();
  loginGeneration(a.scope);
  const before = snapshot(a.scope);
  expect(before).toContain(TID);
  expect(before).not.toContain(null);
  const pressed = await api(second, "POST", "/api/deletions/retry");
  expect(pressed.status).toBe(200);
  expect(pressed.body.result.line).not.toContain("Removed from Codex");
  expect(pressed.body.result.finished).not.toContain("codex");
  expect(pressed.body.result.leftovers).toContainEqual(PAIR);
  expect(snapshot(a.scope), "the scope was touched").toEqual(before);
  expect(a.scope.checkBystander()).toEqual([]);
  expect(pending(w.data).map((entry) => entry.id), "told in the answer, the record ends").not.toContain(a.recordId);
}, 300_000);

it("SW20 row 3: two deletions owe Codex; at the press one scope is clean and private, the other has a generation: Codex is not named, the copy is told, the clean one's conversation is gone", async ({ signal }) => {
  const w = world();
  const first = await boot(w.home);
  const a = await deletedWithScope(first, w, "Clean");
  const b = await deletedWithScope(first, w, "Signed in");
  await stop(first);
  const second = await boot(w.home);
  await waitForDeletionBootPass(second, signal);
  expect(pending(w.data).map((entry) => entry.id), "both records still owed after the start-up pass").toEqual(expect.arrayContaining([a.recordId, b.recordId]));
  await a.release();
  await b.release();
  loginGeneration(b.scope);
  const beforeB = snapshot(b.scope);
  const pressed = await api(second, "POST", "/api/deletions/retry");
  expect(pressed.status).toBe(200);
  expect(pressed.body.result.line).not.toContain("Removed from Codex");
  expect(pressed.body.result.finished).not.toContain("codex");
  expect(pressed.body.result.leftovers).toContainEqual(PAIR);
  expect(snapshot(a.scope), "the clean scope still holds the conversation").toEqual([...a.scope.gone.map(() => null), OID]);
  expect(a.scope.checkBystander()).toEqual([]);
  expect(snapshot(b.scope)).toEqual(beforeB);
}, 300_000);

it("SW20 row 2 (boot row): a restart instead of the press keeps the record owed and its Codex line shown with Try again now, the scope untouched; the press then tells the copy and ends it", async ({ signal }) => {
  const w = world();
  const first = await boot(w.home);
  const a = await deletedWithScope(first, w, "Restarted");
  await stop(first);
  await a.release();
  loginGeneration(a.scope);
  const before = snapshot(a.scope);
  const second = await boot(w.home);
  await waitForDeletionBootPass(second, signal);
  expect(pending(w.data).map((entry) => entry.id), "the start-up pass ended the record with a copy still there").toContain(a.recordId);
  await expect.poll(async () => (await codexLine(second))?.tryAgain, { timeout: 150_000, interval: 2_000, message: "GET /api/deletions/owed shows no Codex line" }).toBe(true);
  expect(snapshot(a.scope), "the scope was touched").toEqual(before);
  const pressed = await api(second, "POST", "/api/deletions/retry");
  expect(pressed.body.result.line).not.toContain("Removed from Codex");
  expect(pressed.body.result.leftovers).toContainEqual(PAIR);
  expect(pending(w.data).map((entry) => entry.id)).not.toContain(a.recordId);
  expect(snapshot(a.scope)).toEqual(before);
}, 300_000);

it("SW20 row 11: a Codex line the owner dismissed is shown again after the restart when the copy now stays; the press tells it and ends the record. Guard: a dismissed line whose copy is merely owed stays hidden", async ({ signal }) => {
  const w = world();
  const first = await boot(w.home);
  const a = await deletedWithScope(first, w, "Dismissed");
  const b = await deletedWithScope(first, w, "Dismissed, private");
  const dismissed = await api(first, "POST", "/api/deletions/dismiss", { covers: [`${a.recordId}:codex`, `${b.recordId}:codex`] });
  expect(dismissed.status).toBe(200);
  expect((dismissed.body.notices as Array<{ id: string }>).some((notice) => notice.id === "owed:codex"), "dismiss must hide the line first").toBe(false);
  await stop(first);
  await a.release();
  loginGeneration(a.scope);
  const second = await boot(w.home);
  await waitForDeletionBootPass(second, signal);
  expect(pending(w.data).map((entry) => entry.id), "the start-up pass ended the record with a copy still there").toContain(a.recordId);
  await expect.poll(async () => (await codexLine(second))?.tryAgain, { timeout: 150_000, interval: 2_000, message: "the dismissed line is not shown again" }).toBe(true);
  const line = await codexLine(second);
  expect((line as { covers?: string[] } | undefined)?.covers, "the private one's dismissal is kept").toEqual([`${a.recordId}:codex`]);
  const pressed = await api(second, "POST", "/api/deletions/retry");
  expect(pressed.body.result.line).not.toContain("Removed from Codex");
  expect(pressed.body.result.leftovers).toContainEqual(PAIR);
  expect(pending(w.data).map((entry) => entry.id)).not.toContain(a.recordId);
}, 300_000);
