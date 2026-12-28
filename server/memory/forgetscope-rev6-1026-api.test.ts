// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses and the fix (record-write.ts writeLineSuccessor, forget-words-places.ts forgetInOldStore C1, restore.ts
// forgetNotebookLines edited/D8 sweep C2) = q1026-forgetscope (FORGET-DESIGN-1222 rev 6, MAIN r142 (1), board :43631); witness contributor =
// q1026-forgetnote; integration = q1026-train8; rulings = MAIN; OPEN NO-OWNER none. Harness taken from q1026-forgetscope r2 (22355352814b,
// test only; its head- provenance product change is NOT taken).
// INVARIANT (P2): a Forget removes the matched lines only. A heading another memory shares with a forgotten notebook chunk ("## Larkspur
// notes") never ends that memory whole: an owner's edit of another bot's chunk, a Copy to copy of that chunk and the owner's edit of such a
// copy keep their own words, at the live Forget, at the next start and after a backup from before the Forget is restored.
// INVARIANT (P1): forgotten words leave everywhere, also where another notebook holds them only as a heading ("## Dock code 7714 orrinsby"):
// that line leaves the owner's edit and the Copy to copy, and only that line.
// Real server, memory active, synthetic words, loopback only; the notebook copies are written by the frozen 1.0.25 importer in the server process.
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
const peek = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 15_000 });
  try { return read(db); } finally { db.close(); }
};
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
/** What the owner recalls for `word`: the memory screen's search (POST /api/memory/action list), every state but deleted. */
const recalled = async (word: string) => {
  const value = await api("POST", "/api/memory/action", { action: "list", query: word, view: "search" });
  return (value.records as Array<{ text?: string }>).filter(row => String(row.text ?? "").toLowerCase().includes(word.toLowerCase())).length;
};
/** How many revisions of the notebook copies (legacy sources) still hold `word` in their stored text. */
const notebookHolds = (word: string) => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(lower(payload),lower(?))>0").get(word) as { n: number }).n));
const newest = (id: string) => peek(db => db.prepare("SELECT version,state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { version: number; state: string; text: string });
/** The newest version of `id` is live (not deleted) and still holds `word`. */
const kept = (id: string, word: string) => { const row = newest(id); return row.state !== "deleted" && row.text.toLowerCase().includes(word); };
const chunkOf = (botId: string) => peek(db => String((db.prepare("SELECT s.id FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id>='legacy:' AND s.id<'legacy;' AND json_extract(v.payload,'$.path') LIKE ?").get(`%/${botId}/MEMORY.md`) as { id: string }).id)) + ":chunk:0";
const scopeOf = (id: string) => peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(id) as { s: string }).s));
const other = (not: string) => peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(not) as { id: string }).id));
const HEADING = "## Larkspur notes";

posixOnly("q1026-forgetscope rev 6: a Forget takes the matched lines only, and takes them everywhere", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    await secret();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("FORGETSCOPE W2 HEADING-ONLY: forgotten words another notebook holds only as a heading leave the owner edit and the copy, their other lines stay", async () => {
    await fixture.restart();
    await secret();
    const WORDS = "Dock code 7714 orrinsby";
    // H's notebook holds the words as a bare heading, B's as a heading over the owner's own lines (synthetic bot ids)
    const notebooks: Record<string, string> = {
      fxdockh0: `## ${WORDS}\n- ivelstow: notebook H's own line.\n`,
      fxdockb0: `- fenwold: notebook B's own line.\n## ${WORDS}\n- glenmarch: notebook B's other line.\n`,
    };
    for (const [id, text] of Object.entries(notebooks)) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", id, "memory"), { recursive: true });
      writeFileSync(join(fixture.info.dataDir, "workspaces", id, "MEMORY.md"), text);
    }
    const bots = Object.keys(notebooks).map(id => ({ id }));
    expect((await seedLegacyImport(fixture.info.dataDir, bots.map(bot => ({ kind: "bot" as const, botId: bot.id })), { bots })).length).toBeGreaterThanOrEqual(2);
    const [chunkH, chunkB] = bots.map(bot => chunkOf(bot.id)) as [string, string];
    // both forgotten memories sit in ONE scope, so their keys share a scope's rows: a Copy to copy of H's chunk and the owner's own memory P
    const copyP = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fxscope-w2-plain", text: `${WORDS}\njessamyn: the owner's plain note.` })).record as { id: string };
    const scope = scopeOf(copyP.id);
    const copyH = (await api("POST", "/api/memory/action", { action: "promote", id: chunkH, version: newest(chunkH).version, scopeId: scope })).record as { id: string };
    const copyB = (await api("POST", "/api/memory/action", { action: "promote", id: chunkB, version: newest(chunkB).version, scopeId: scope })).record as { id: string };
    await api("POST", "/api/memory/action", { action: "correct", id: chunkB, version: newest(chunkB).version, text: `## ${WORDS}\n- hollowmere: the owner's own words.` });
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const held = () => ({ editB: kept(chunkB, "orrinsby"), copyB: kept(copyB.id, "orrinsby") });
    const own = () => ({ editB: kept(chunkB, "hollowmere"), copyB: kept(copyB.id, "glenmarch"), copyBfirst: kept(copyB.id, "fenwold") });
    // precondition, not the witness
    expect({ ...held(), plain: kept(copyP.id, "orrinsby"), own: own() }).toEqual({ editB: true, copyB: true, plain: true, own: { editB: true, copyB: true, copyBfirst: true } });
    // the bare heading first, then the plain words, each through the running server's route (POST /api/memory/action)
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: copyH.id });
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // from 1.0.28 on the same whole line leaves every other saved memory at once, as a heading or plain (docs/memory.md, Forget); the owner's
    // plain memory keeps its own line, for its own Forget
    expect({ words: kept(copyP.id, "orrinsby"), own: kept(copyP.id, "jessamyn"), ...held() }, "after the Forget of the bare heading").toEqual({ words: false, own: true, editB: false, copyB: false });
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: copyP.id });
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // WITNESS (live): the owner's edit and the copy hold the forgotten words (as a heading): they leave
    expect(held(), "live Forget: forgotten words stayed in an owner edit or a Copy to copy because they were a heading there").toEqual({ editB: false, copyB: false });
    // WITNESS (live, P2): only that line left: the owner's own words in the edit and the copy's other lines stay
    expect(own(), "live Forget: a heading-only match ended the owner's other words").toEqual({ editB: true, copyB: true, copyBfirst: true });
    expect({ orrinsby: await recalled("orrinsby"), notebook: notebookHolds("orrinsby") }, "live Forget: the forgotten words are still recalled").toEqual({ orrinsby: 0, notebook: 0 });
    // WITNESS (start): the start pass keeps them gone
    await fixture.restart();
    await secret();
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect({ ...held(), orrinsby: await recalled("orrinsby") }, "start: forgotten words came back").toEqual({ editB: false, copyB: false, orrinsby: 0 });
    expect({ ...own(), hollowmere: await recalled("hollowmere") }, "start: the owner's other words were lost").toEqual({ editB: true, copyB: true, copyBfirst: true, hollowmere: 1 });
    // the server stays up for W1 (W1's restore leaves memory switched off, so W2 runs first)
  }, 300_000);

  it("FORGETSCOPE W6 SHARED HEADING: live Forget, start and restore keep owner edits and copies that share only a heading", async () => {
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    // bot A's notebook chunk is forgotten; bot B's and bot C's notebooks share A's heading, C also its plain line (synthetic bot ids)
    const notebooks: Record<string, string> = {
      fxlarka0: `- alderwyn: notebook A's own line.\n${HEADING}\n- quenby gate 4471\n`,
      fxlarkb0: `- bramwick: notebook B's own line.\n${HEADING}\n- brightholm: notebook B's other line.\n`,
      fxlarkc0: "- cindervale: notebook C's own line.\n",
    };
    for (const [id, text] of Object.entries(notebooks)) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", id, "memory"), { recursive: true });
      writeFileSync(join(fixture.info.dataDir, "workspaces", id, "MEMORY.md"), text);
    }
    const bots = Object.keys(notebooks).map(id => ({ id }));
    expect((await seedLegacyImport(fixture.info.dataDir, bots.map(bot => ({ kind: "bot" as const, botId: bot.id })), { bots })).length).toBeGreaterThanOrEqual(3);
    const [chunkA, chunkB, chunkC] = bots.map(bot => chunkOf(bot.id)) as [string, string, string];
    // the owner's work in other scopes: a Copy to copy of B's chunk, the owner's edit of a copy of that copy, the owner's edit of B's chunk;
    // and the real copies: a Copy to copy of A's chunk, and an owner edit of C's chunk that holds A's plain line
    const copyB = (await api("POST", "/api/memory/action", { action: "promote", id: chunkB, version: newest(chunkB).version, scopeId: other(scopeOf(chunkB)) })).record as { id: string; version: number };
    const copyB2 = (await api("POST", "/api/memory/action", { action: "promote", id: copyB.id, version: copyB.version, scopeId: scopeOf(chunkB) })).record as { id: string; version: number };
    await api("POST", "/api/memory/action", { action: "correct", id: copyB2.id, version: copyB2.version, text: `${HEADING}\n- tansybrook: the owner's own words.` });
    await api("POST", "/api/memory/action", { action: "correct", id: chunkB, version: newest(chunkB).version, text: `${HEADING}\n- moorvale: the owner's own words.` });
    const copyA = (await api("POST", "/api/memory/action", { action: "promote", id: chunkA, version: newest(chunkA).version, scopeId: other(scopeOf(chunkA)) })).record as { id: string; version: number };
    await api("POST", "/api/memory/action", { action: "correct", id: chunkC, version: newest(chunkC).version, text: "- quenby gate 4471\n- harnwood: the owner's words beside it." });
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const owner = () => ({ editB: kept(chunkB, "moorvale"), copyB: kept(copyB.id, "brightholm"), editCopyB: kept(copyB2.id, "tansybrook") });
    const copies = () => ({ copyA: kept(copyA.id, "quenby"), editC: kept(chunkC, "quenby") });
    // preconditions, not the witness: every memory is there before the Forget
    expect({ ...owner(), ...copies() }).toEqual({ editB: true, copyB: true, editCopyB: true, copyA: true, editC: true });
    const root = mkdtempSync(`${fixture.info.dataDir}-restore-`);
    try {
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart();
      await secret();

      // LIVE: the owner forgets bot A's chunk through the running server's route (POST /api/memory/action)
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: chunkA });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      // WITNESS (live): the shared heading ended none of the owner's other words
      expect(owner(), "live Forget: a shared heading ended an unrelated owner edit or copy").toEqual({ editB: true, copyB: true, editCopyB: true });
      expect({ moorvale: await recalled("moorvale"), tansybrook: await recalled("tansybrook"), brightholm: await recalled("brightholm") }, "live Forget: the owner no longer recalls their own words").toEqual({ moorvale: 1, tansybrook: 1, brightholm: 1 });
      // CONTROLS (live): the real copies leave, the heading leaves every notebook copy, B's notebook lines stay
      expect(copies(), "live Forget: a real copy of the forgotten words stayed").toEqual({ copyA: false, editC: false });
      expect({ quenby: await recalled("quenby"), alderwyn: await recalled("alderwyn") }, "live Forget: the forgotten words are still recalled").toEqual({ quenby: 0, alderwyn: 0 });
      expect({ heading: notebookHolds("larkspur"), quenby: notebookHolds("quenby"), brightholm: notebookHolds("brightholm") > 0 }, "live Forget: notebook copies").toEqual({ heading: 0, quenby: 0, brightholm: true });

      // START: the start pass reapplies every stored key (restore.ts applyStoredLineKeysAtStart)
      await fixture.restart();
      await secret();
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      // WITNESS (start)
      expect(owner(), "start: a shared heading ended an unrelated owner edit or copy").toEqual({ editB: true, copyB: true, editCopyB: true });
      expect({ moorvale: await recalled("moorvale"), brightholm: await recalled("brightholm") }, "start: the owner no longer recalls their own words").toEqual({ moorvale: 1, brightholm: 1 });
      // CONTROLS (start)
      expect({ ...copies(), quenby: await recalled("quenby"), heading: notebookHolds("larkspur") }, "start: a forgotten word came back").toEqual({ copyA: false, editC: false, quenby: 0, heading: 0 });

      // RESTORE: the backup from before the Forget, restored over this installation, reviewed, activated and started
      await fixture.stop();
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart().catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
      await secret();
      // precondition, not the witness: this is the restored backup (A's Copy to copy is back as a row)
      expect(peek(db => Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id=? LIMIT 1").get(copyA.id))), "not the restored installation").toBe(true);
      // WITNESS (restore)
      expect(owner(), "restore: a shared heading ended an unrelated owner edit or copy").toEqual({ editB: true, copyB: true, editCopyB: true });
      expect({ moorvale: await recalled("moorvale"), brightholm: await recalled("brightholm") }, "restore: the owner no longer recalls their own words").toEqual({ moorvale: 1, brightholm: 1 });
      // CONTROLS (restore)
      expect({ ...copies(), quenby: await recalled("quenby"), heading: notebookHolds("larkspur") }, "restore: a forgotten word came back").toEqual({ copyA: false, editC: false, quenby: 0, heading: 0 });
      await fixture.stop();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 300_000);
});
