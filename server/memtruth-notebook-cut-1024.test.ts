// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (PEERS pick 3): always-on memory that is cut off says so, with numbers. MEMORY.md past its 200-line / 24,000-byte
// load budget and GENERAL.md past its 16,000-byte render cap used to drop their tail with no count (GENERAL.md with no word at all).
// The bot now reads "showing N of M lines (X of Y bytes); read the file for the rest", and the Memory screen gets the same line counts.
// The prompt is built as index.ts builds it (standingContextParts, memorySystemPrompt); the screen reads readMemoryFile, the reader
// of GET /api/bots/:id/memory.
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase } from "./database.ts";
import { Store } from "./store.ts";
import { teamIdFor } from "./team-identities.ts";
import { partitionRoots } from "./execution-audience.ts";
import { standingContextParts } from "./standing-context.ts";
import { reconcileMemoryRoster } from "./memory/policy.ts";
import { memorySystemPrompt, notebookRoot, readMemoryFile } from "./workspace.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

useOutsideStoreFixture();
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });

const note = (n: number) => `- Note ${n}: label every shared box with its owner and the date it was packed.`;
const lines = (count: number) => Array.from({ length: count }, (_, n) => note(n)).join("\n") + "\n";

it("W-P3a a MEMORY.md past its 200-line budget tells the bot how much it sees, with or without file tools, and the screen the same", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const bot = store.createBot();
  const text = lines(260), total = text.split("\n").length, bytes = Buffer.byteLength(text);
  mkdirSync(notebookRoot(bot.id), { recursive: true });
  writeFileSync(join(notebookRoot(bot.id), "MEMORY.md"), text);
  const shownBytes = Buffer.byteLength(text.split("\n").slice(0, 200).join("\n"));
  const expected = `[MEMORY.md: showing 200 of ${total} lines (${shownBytes} of ${bytes} bytes); read the file for the rest.]`;
  expect([memorySystemPrompt(bot.id, { fileTools: true }).includes(expected), memorySystemPrompt(bot.id, { fileTools: false }).includes(expected)]).toEqual([true, true]);
  const screen = readMemoryFile(bot.id);
  expect({ truncated: screen.truncated, shownLines: screen.shownLines, totalLines: screen.totalLines }).toEqual({ truncated: true, shownLines: 200, totalLines: total });
});

it("W-P3b a GENERAL.md past its 16,000-byte render cap tells the bot how much it sees", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const iris = store.createBot(); store.patchBot(iris.id, { name: "Iris", section: "Design" });
  const sales = teamIdFor("Sales");
  iris.partitionedAt = 1; iris.sharedWith = { mode: "list", teams: [{ id: sales, name: "Sales" }] };
  store.createSharedWorkTask(iris.id, sales);
  const general = partitionRoots(iris, { kind: "general" })[0]; mkdirSync(general, { recursive: true });
  const text = Array.from({ length: 190 }, (_, n) => `${note(n)} Keep the archive shelf tidy and dated.`).join("\n") + "\n", bytes = Buffer.byteLength(text);
  expect(bytes).toBeGreaterThan(16_000);
  writeFileSync(join(general, "GENERAL.md"), text);
  reconcileMemoryRoster(store);
  const prompt = standingContextParts(iris, { ownerAudience: true, fileTools: false, partition: { kind: "team", teamId: sales } }).memory;
  const rendered = text.slice(0, 16_000);
  expect(prompt).toContain(`[GENERAL.md: showing ${rendered.split("\n").length} of ${text.split("\n").length} lines (16000 of ${bytes} bytes); read the file for the rest.]`);
});

it("GUARD a notebook the budget does not cut carries no cut line", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const bot = store.createBot();
  mkdirSync(notebookRoot(bot.id), { recursive: true });
  writeFileSync(join(notebookRoot(bot.id), "MEMORY.md"), lines(20));
  expect(memorySystemPrompt(bot.id, { fileTools: true })).not.toContain("read the file for the rest");
  expect(readMemoryFile(bot.id).shownLines).toBeUndefined();
});
