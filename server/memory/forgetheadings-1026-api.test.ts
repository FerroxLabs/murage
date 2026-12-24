// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-forgetheadings (MAIN-RULING 2026-12-09T11:27:01Z on ASTRA q1025-nopace forget.ts:126); the line keys =
// line-keys.ts; the Forget = forget.ts; rulings = MAIN.
// An owner Forget keys the forgotten words line by line, and every notebook copy an older build imported (legacy sources and their chunks)
// loses each keyed line. Before this lane a Markdown heading or a fence line was never keyed, so "# Gate code 4827" forgotten in a chat line
// or a saved memory stayed recallable from the notebook's chunk. A bare heading ("# Notes", "```bash") is keyed too since MAIN-RULING
// 2026-12-09T21:53:07Z (:19871, option C): only that line leaves each notebook copy, its chunk's other lines stay. Real server, memory active, synthetic text, loopback only; the
// notebook copy is written as an upgraded store holds it (the frozen 1.0.25 importer in the server process, notebook import being gone).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { LEGACY_IMPORT_SEED_HOOK, seedLegacyImport } from "../testing/legacy-import-seed.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value).slice(0, 400)}`).toBeLessThan(300);
  return value;
};
const peek = <T>(read: (db: DatabaseSync) => T, dir = fixture.info.dataDir): T => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true, timeout: 15_000 });
  try { return read(db); } finally { db.close(); }
};
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
/** What the owner recalls for `word`: the memory screen's search (POST /api/memory/action list), every state but deleted. */
const recalled = async (word: string) => {
  const records = (await api("POST", "/api/memory/action", { action: "list", query: word, view: "search" })).records as Array<{ text?: string }>;
  expect(Array.isArray(records)).toBe(true);
  return records.filter(row => String(row.text ?? "").toLowerCase().includes(word.toLowerCase())).length;
};
/** How many revisions of the bot's notebook copy (legacy sources) still hold `word` in their stored text (in `dir`'s messages.db). */
const notebookHolds = (word: string, dir?: string) => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(lower(payload),lower(?))>0").get(word) as { n: number }).n), dir);

/** One row per line kind the import re-imports and the Forget now keys (SITES.md), each through one of the two ways an owner forgets words. */
const ROWS = [
  // Each row its own bare heading and fence: a line key is global, so a row's Forget would otherwise leave the next row's notebook without them.
  { name: "SOURCE chat line", kind: "source" as const, word: "zephyrquill", fence: "brindlecove", keep: "fernkeep", bare: ["# Notes", "```bash"] },
  { name: "RECORD saved memory", kind: "record" as const, word: "quorvalith", fence: "tamsinlode", keep: "mosskeep", bare: ["## Todo list", "~~~json"] },
];
/** The forgotten words: a bare heading and a bare fence (never keyed), a heading and a fence line that hold the forgotten words. */
const forgotten = (row: typeof ROWS[number]) => `${row.bare[0]}\n${row.bare[1]}\n# Gate code ${row.word} 4827\n\`\`\`vault ${row.fence} 5531`;
/** The bot's MEMORY.md: the bare heading and fence in chunk 0 (bytes 0-2047) with lines the owner keeps, the worded heading (another level)
 * in chunk 1 and the worded fence (the other fence mark) in chunk 2. No other line holds the forgotten words. */
const notebook = (row: typeof ROWS[number] & { near?: string }) => {
  const filler = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `- ${tag} tip ${i}: water the fern on day ${i} and keep it out of direct sun.`).join("\n");
  return `${row.bare[0]}\n${row.bare[1]}\n${filler(row.keep, 30)}\n\`\`\`\n${filler("shelf", 2)}\n## Gate code ${row.word} 4827\n${row.near ? `- ${row.near}: the line beside the gate.\n` : ""}${filler("shelf", 30)}\n~~~vault ${row.fence} 5531\n${filler("shelf", 10)}\n`;
};

posixOnly("q1026-forgetheadings: an owner Forget clears its words from the notebook copy's headings and fences, bare ones too, and keeps the rest", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(ROWS)("FORGETHEADINGS $name: Forget, then the notebook copy recalls no forgotten heading or fence and keeps the other lines", async (row) => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: `Fixture ${row.keep}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    const text = notebook(row);
    expect(Buffer.byteLength(text.slice(0, text.indexOf("## Gate")))).toBeGreaterThan(2048);
    expect(Buffer.byteLength(text.slice(0, text.indexOf("~~~vault")))).toBeGreaterThan(4096);
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), text);
    const chunks = await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: bot.id }], { bots: [bot] });
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    // the owner's words, through the owner's own route: a chat line (captured as a memory source) or a saved memory
    let target: { kind: "source" | "record"; id: string };
    if (row.kind === "source") {
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: forgotten(row) });
      let id = "";
      await expect.poll(() => (id = peek(db => String((db.prepare("SELECT id FROM memory_sources WHERE id>=? AND id<? AND instr(json_extract((SELECT payload FROM memory_source_versions v WHERE v.source_id=memory_sources.id ORDER BY revision DESC LIMIT 1),'$.text'),?)>0 LIMIT 1").get(`message:${bot.threadId}:`, `message:${bot.threadId};`, row.word) as { id?: string } | undefined)?.id ?? ""))), { timeout: 30_000 }).not.toBe("");
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      target = { kind: "source", id };
    } else {
      target = { kind: "record", id: (await api("POST", "/api/memory/action", { action: "remember", actionId: `fixture-${row.keep}`, text: forgotten(row) })).record.id };
    }

    // preconditions, not the witness: the notebook copy holds each forgotten heading and fence, and the owner recalls them from it
    expect(notebookHolds(row.word)).toBeGreaterThan(0);
    expect(await recalled(row.word)).toBeGreaterThan(0);
    expect(await recalled(row.fence)).toBeGreaterThan(0);
    expect(await recalled(row.keep)).toBeGreaterThan(0);

    // the owner's Forget, through the running server's route (POST /api/memory/action)
    await api("POST", "/api/memory/action", { action: "forget", kind: target.kind, id: target.id });

    // WITNESS: nothing the owner forgot is recallable from the notebook copy, a heading's or a fence's words included
    expect({ heading: await recalled(row.word), fence: await recalled(row.fence) }, "forgotten heading/fence still recallable").toEqual({ heading: 0, fence: 0 });
    // and no revision of the notebook copy's stored text holds them (a backup restore or re-chunk reads it)
    expect({ heading: notebookHolds(row.word), fence: notebookHolds(row.fence) }, "forgotten heading/fence still in the notebook copy").toEqual({ heading: 0, fence: 0 });
    // WITNESS (flipped from the bare-kept GUARD by MAIN-RULING :19871 bound (1): "the 'bare heading' exemption at line-keys.ts:15 is
    // DELETED"): the bare heading and fence were forgotten too, so they leave the copy, and the chunk holding them keeps the owner's kept lines
    expect({ bare: notebookHolds(row.bare[0]) + notebookHolds(row.bare[1]), keep: await recalled(row.keep) > 0 }, "a forgotten bare heading stayed, or its chunk was ended").toEqual({ bare: 0, keep: true });
  }, 120_000);

  // restore.ts:120 (SITES.md): a backup made after the notebook copy was imported and before the owner's Forget holds the heading and the
  // fence in the copy's stored text; restoring it over this installation (installation-restore.ts restoreInstallation, which merges this
  // installation's Forgets at :118 -> restore.ts mergeDestinationMemoryDeletions) blanks every keyed line. Last row: it leaves the server stopped.
  it("FORGETHEADINGS RESTORE: a backup made before the owner's Forget, restored, keeps no forgotten heading or fence in the notebook copy", async () => {
    const row = { name: "RESTORE", kind: "record" as const, word: "vellumtarn", fence: "orrisbeck", keep: "sedgekeep", bare: ["# Ideas", "```sh"], near: "wealdmoor" };
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: `Fixture ${row.keep}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), notebook(row));
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: bot.id }], { bots: [bot] })).length).toBeGreaterThanOrEqual(3);
    const record = (await api("POST", "/api/memory/action", { action: "remember", actionId: `fixture-${row.keep}`, text: forgotten(row) })).record as { id: string };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // precondition, not the witness: the notebook copy holds the forgotten heading and fence when the backup is made
    expect(Math.min(notebookHolds(row.word), notebookHolds(row.fence))).toBeGreaterThan(0);
    const root = mkdtempSync(`${fixture.info.dataDir}-restore-`);
    try {
      // the owner's backup before the Forget (the installation archive, written on the stopped installation as the app writes it)
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart();
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      // the owner's Forget through the running server's route, then that backup restored over this installation
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      await fixture.stop();
      // the fixture's own loader files in the data folder (scripts/control-murage.ts), not app data: the restore swaps the folder without them
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      // precondition, not the witness: the installation now is the restored backup (the restore's review marker, its notebook copy there)
      expect({ restored: existsSync(join(fixture.info.dataDir, (await import("../../electron/restore-review.mjs")).RESTORE_REVIEW_FILE)), notebook: notebookHolds(row.keep) > 0 }, "not the restored installation").toEqual({ restored: true, notebook: true });
      // WITNESS: no revision of the restored notebook copy's stored text holds the forgotten heading's or fence's words
      expect({ heading: notebookHolds(row.word), fence: notebookHolds(row.fence) }, "restored notebook copy keeps a forgotten heading/fence").toEqual({ heading: 0, fence: 0 });
      // WITNESS (flipped from the bare-kept GUARD by MAIN-RULING :19871 bound (1)): each keyed line is blanked in place, the bare heading and
      // fence included, and only they: the kept lines stay restored
      expect({ bare: notebookHolds(row.bare[0]) + notebookHolds(row.bare[1]), keep: notebookHolds(row.keep) > 0 }, "the restore kept a forgotten bare heading or blanked a kept line").toEqual({ bare: 0, keep: true });
      // W7 (DESIGN-FORGETHEADINGS-1026 D4): the restored installation, started, recalls no forgotten word and still recalls the line beside the
      // forgotten heading (its chunk's version the backup held was ended by the merged tombstone and replaced by V+1 from the blanked revision)
      // reviewed and activated as the recovery command does, and the restored app started (forgetwit-project-1025.test.ts R6)
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart().catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      expect({ heading: await recalled(row.word), fence: await recalled(row.fence) }, "the restored installation recalls a forgotten word").toEqual({ heading: 0, fence: 0 });
      expect(await recalled(row.near), "the restore lost the line beside the forgotten heading").toBeGreaterThan(0);
      await fixture.stop();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 180_000);
});

// Each restore witness below on its own server: a restored installation is left reviewed with engines disabled and its memory paused
// (installation-restore.ts), so no owner action after it can seed the next witness (the full file failed W15R at setup before r14).
posixOnly("q1026-forgetheadings W15R: a restore keeps the owner's correction of a Copy to copy", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  // W15R COPY RESTORE (D8 at restore; ASTRA r11 pre-check High): the owner used Copy to on a notebook chunk and corrected the copy to words of
  // their own; a backup is written, the line is forgotten (the copy's older version holds it and is ended alone, the correction is kept), and the
  // backup is restored. The restore ends the copy's older version again from the merged keys and keeps the correction, as the live Forget did.
  it("FORGETHEADINGS W15R COPY RESTORE: a restore keeps the owner's own correction of a Copy to copy and ends the copy's version holding the line", async () => {
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    // a synthetic bot id (as W7(b)): no engine is needed to import a notebook copy
    const bot = { id: "fxquillrest0" };
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), "- quillrest: kept line.\nDock code 6630 pellbrook\n");
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: bot.id }], { bots: [bot] })).length).toBeGreaterThanOrEqual(1);
    const chunk = peek(db => db.prepare("SELECT id,version,scope_id AS scope FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND instr(text,'pellbrook')>0 ORDER BY version DESC LIMIT 1").get() as { id: string; version: number; scope: string });
    const scopeId = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(chunk.scope) as { id: string }).id));
    const copy = (await api("POST", "/api/memory/action", { action: "promote", id: chunk.id, version: chunk.version, scopeId })).record as { id: string; version: number };
    await api("POST", "/api/memory/action", { action: "correct", id: copy.id, version: copy.version, text: "- sallowmere: the owner's own words." });
    const record = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-quillrest", text: "Dock code 6630 pellbrook" })).record as { id: string };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const root = mkdtempSync(`${fixture.info.dataDir}-restore-`);
    try {
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart();
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      // precondition, not the witness: the live Forget kept the correction (the live recall of the line is W15's)
      expect(await recalled("sallowmere")).toBe(1);
      await fixture.stop();
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart().catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      // precondition, not the witness: this is the restored backup (the record the owner saved before the backup is back as the backup held it)
      expect(peek(db => Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id=? LIMIT 1").get(copy.id))), "not the restored installation").toBe(true);
      expect(await recalled("sallowmere"), "the restore deleted the owner's own correction of a Copy to copy").toBe(1);
      expect(await recalled("pellbrook"), "the restored installation recalls the forgotten line from a Copy to copy").toBe(0);
      await fixture.stop();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 180_000);
});

posixOnly("q1026-forgetheadings W15R2: a restore ends the Copy to copies of a chunk holding a fragment of the forgotten line", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  // W15R2 FRAGMENT RESTORE (r13 NEXT 3, CHECKLIST row "restore path for a fragment copy"): a forgotten line crosses the notebook's 2048-byte
  // chunk edge, so each chunk holds a fragment of it with no line key of its own; the owner used Copy to on both chunks (and a Copy to of a
  // copy, and corrected one more copy to words of their own); a backup is written, the line is forgotten, and the backup (which holds every
  // copy with its fragment and no line key) is restored. The restore (restoreInstallation -> applyMemoryTombstones -> forgetNotebookLines)
  // ends each fragment copy and keeps the correction, as the live Forget did (W15b).
  it("FORGETHEADINGS W15R2 FRAGMENT RESTORE: a restore ends the Copy to copies of a chunk holding a fragment of the forgotten line, a correction stays", async () => {
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    const secret = async () => { headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
    const line = "Wickenshaw 7 tallowfen ssssssssss quarrelyn " + "t".repeat(50);
    const head = `- rushbourne: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    expect(Buffer.byteLength(`${head}${pad}\n`) < 2048 && Buffer.byteLength(`${head}${pad}\n${line}`) > 2048).toBe(true);
    const bot = { id: "fxfragrestore0" };
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), `${head}${pad}\n${line}\n- thornwhistle: the second chunk's own line.\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: bot.id }], { bots: [bot] })).length).toBeGreaterThanOrEqual(1);
    const chunks = peek(db => (db.prepare("SELECT DISTINCT id FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND (instr(text,'rushbourne')>0 OR instr(text,'thornwhistle')>0) ORDER BY id").all() as Array<{ id: string }>).map(row => row.id));
    const newest = (id: string) => peek(db => db.prepare("SELECT version,scope_id AS scope,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { version: number; scope: string; text: string });
    // precondition: two chunks, each holding a fragment only (the first words in chunk 0, the last in chunk 1)
    expect({ n: chunks.length, a: newest(chunks[0]!).text.includes("tallowfen") && !newest(chunks[0]!).text.includes("quarrelyn"), b: newest(chunks[1]!).text.includes("quarrelyn") && !newest(chunks[1]!).text.includes("Wickenshaw") }).toEqual({ n: 2, a: true, b: true });
    const scopeId = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(newest(chunks[0]!).scope) as { id: string }).id));
    const promote = async (id: string, version: number, scope: string) => (await api("POST", "/api/memory/action", { action: "promote", id, version, scopeId: scope })).record as { id: string; version: number };
    const copyA = await promote(chunks[0]!, newest(chunks[0]!).version, scopeId);
    const copyB = await promote(chunks[1]!, newest(chunks[1]!).version, scopeId);
    const deeper = await promote(copyB.id, copyB.version, newest(chunks[0]!).scope);
    const owned = await promote(chunks[1]!, newest(chunks[1]!).version, scopeId);
    await api("POST", "/api/memory/action", { action: "correct", id: owned.id, version: owned.version, text: "- gorsewell: the owner's own words." });
    const record = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-fragrestore", text: line })).record as { id: string };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // precondition: before the Forget, both fragments are recalled from the chunks and the copies
    expect({ first: await recalled("tallowfen") >= 3, last: await recalled("quarrelyn") >= 4, own: await recalled("gorsewell") }).toEqual({ first: true, last: true, own: 1 });
    const copied = Object.fromEntries([copyA, copyB, deeper].map(copy => [copy.id, peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(copy.id, copy.version) as { text: string }).text))]));
    const root = mkdtempSync(`${fixture.info.dataDir}-fragrestore-`);
    try {
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart();
      await secret();
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      // (no assertion on the live state: the live Forget is W15b's, and on a base without the fragment rule the witness below must be reached)
      await fixture.stop();
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart();
      await secret();
      // precondition, not the witness: this is the restored backup (the copies the backup held are back)
      expect(peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records WHERE version=1 AND id IN (?,?,?)").get(copyA.id, copyB.id, deeper.id) as { n: number }).n)), "not the restored installation").toBe(3);
      // WITNESS: no restored copy recalls either fragment of the forgotten line, and none keeps it in its stored text
      expect({ first: await recalled("tallowfen"), last: await recalled("quarrelyn") }, "the restored installation recalls a fragment of the forgotten line from a Copy to copy").toEqual({ first: 0, last: 0 });
      expect(peek(db => db.prepare("SELECT id,state,text FROM memory_records WHERE version=1 AND id IN (?,?,?) ORDER BY id").all(copyA.id, copyB.id, deeper.id).map(row => ({ ...row }))), "a restored fragment copy kept its words")
        .toEqual([copyA.id, copyB.id, deeper.id].sort().map(id => ({ id, state: "deleted", text: "" })));
      // WITNESS (FORGET-DESIGN-1222 :71 per version; ASTRA r4 High 1): each restored copy's newest version holds no fragment and exactly its
      // other lines; the owner's correction and the notebook's lines on either side of the edge stay
      expect([copyA, copyB, deeper].map(copy => peek(db => ({ ...db.prepare("SELECT state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(copy.id) }))), "the restore lost a fragment copy's other lines, or kept the fragment")
        .toEqual([copyA, copyB, deeper].map(copy => ({ state: "active", text: copied[copy.id]!.split("\n").filter(l => !/wickenshaw|tallowfen|quarrelyn/i.test(l)).join("\n") })));
      expect({ own: await recalled("gorsewell"), a: await recalled("rushbourne"), b: await recalled("thornwhistle") }, "the restore lost the owner's correction or a notebook line beside the edge").toEqual({ own: 1, a: 2, b: 3 });
      await fixture.stop();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);
});

// W7(b) (DESIGN-FORGETHEADINGS-1026 r2 D2 version rule, FABLE :19995): a backup written while the notebook chunk is at V, then TWO owner Forgets
// of two lines of that chunk (V ends, V+1 is cut and ends, V+2 is cut), then that backup restored over this installation. The merged ledger
// denies (chunk, V) and (chunk, V+1), so the successor the restore cuts must be V+2: a V+1 would be refused by every reader and the chunk's
// third line lost for good. Its own server (the restore leaves the installation reviewed with engines disabled).
posixOnly("q1026-forgetheadings W7(b): a restore after two Forgets of one notebook chunk keeps the chunk's other line", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("FORGETHEADINGS W7(b) TWICE: backup at V, two Forgets of two lines, restore: successor V+2, the third line recalled", async () => {
    const lines = { x: "## Gate code 3141 calderwyck", y: "Locker 2718 drummelow", third: "tansyhurst" };
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    const bot = { id: "fxtwice0" };
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), `- ${lines.third}: the chunk's line the owner keeps.\n${lines.x}\n${lines.y}\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot", botId: bot.id }], { bots: [bot] })).length).toBeGreaterThanOrEqual(1);
    const chunk = peek(db => String((db.prepare("SELECT r.id FROM memory_records r JOIN memory_source_versions v ON v.source_id=substr(r.id,1,instr(r.id,':chunk:')-1) WHERE r.id>='legacy:' AND r.id<'legacy;' AND json_extract(v.payload,'$.path') LIKE ? LIMIT 1").get(`%/${bot.id}/MEMORY.md`) as { id: string }).id));
    const newest = (dir?: string) => peek(db => (db.prepare("SELECT version,state FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(chunk) as { version: number; state: string }), dir);
    const x = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-twice-x", text: lines.x.replace(/^## /, "") })).record as { id: string };
    const y = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-twice-y", text: lines.y })).record as { id: string };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const v = newest().version;
    expect(await recalled(lines.third)).toBe(1);
    const root = mkdtempSync(`${fixture.info.dataDir}-twice-`);
    try {
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "at-v.zip"));
      await fixture.restart();
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      for (const record of [x, y]) { await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id }); await expect.poll(idle, { timeout: 30_000 }).toBe(true); }
      // (no assertion on the live state here: base f23af7a729 ends the chunk whole at the first Forget, and the witness below must be reached)
      await fixture.stop();
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      expect(existsSync(join(fixture.info.dataDir, (await import("../../electron/restore-review.mjs")).RESTORE_REVIEW_FILE)), "not the restored installation").toBe(true);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart();
      headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
      expect({ x: await recalled("calderwyck"), y: await recalled("drummelow") }, "the restored installation recalls a forgotten line").toEqual({ x: 0, y: 0 });
      // WITNESS (D2 version rule): the successor the restore cut sits above every tombstoned version (V+2), and the third line is recalled
      expect(await recalled(lines.third), "the restore's successor reused a denied version: the chunk's third line is lost").toBe(1);
      expect(newest(), "successor not V+2").toEqual({ version: v + 2, state: "active" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);
});
