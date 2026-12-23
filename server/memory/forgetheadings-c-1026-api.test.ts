// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-forgetheadings (MAIN-RULING 2026-12-09T21:53:07Z on QUESTION :19572, option C, bound (4); RULING-FIT
// 2026-12-09T22:42:03Z); the design page = q1026-forgetheadings-design (_small/DESIGN-FORGETHEADINGS-1026.md W1-W11); the line keys =
// line-keys.ts; the Forget = forget.ts; the notebook copy replace = restore.ts forgetNotebookLines; rulings = MAIN.
// An owner Forget takes its words out of every notebook copy an older build imported, whatever kind of line held them, and nothing else:
// a forgotten "# Fernhill" (two words or fewer, no digit) is no longer recalled from any copy, and a forgotten "## Step 1" leaves its chunk's
// other lines recalled (the chunk's version is replaced by one cut from the blanked notebook, never ended whole). Real server, memory active,
// synthetic text, loopback only; the notebook copies are written as an upgraded store holds them (the frozen 1.0.25 importer in the server
// process), one notebook per synthetic bot id so N=1000 copies cost no bot setup (imported 20 at a time, the importer's selection limit, and the server restarted every 19 imports, its preview limit).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { LEGACY_IMPORT_SEED_HOOK, seedLegacyImport } from "../testing/legacy-import-seed.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { turnSecret } from "../turn-credential.ts";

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
/** What the owner recalls for `word`: the memory screen's search (POST /api/memory/action list), every state but deleted, every page. */
const recalled = async (word: string) => {
  let n = 0, cursor: string | undefined;
  for (let page = 0; page < 400; page++) {
    const value = await api("POST", "/api/memory/action", { action: "list", query: word, view: "search", ...(cursor ? { cursor } : {}) });
    const records = value.records as Array<{ text?: string }>;
    expect(Array.isArray(records)).toBe(true);
    n += records.filter(row => String(row.text ?? "").toLowerCase().includes(word.toLowerCase())).length;
    if (!value.nextCursor || value.nextCursor === cursor) break;
    cursor = value.nextCursor;
  }
  return n;
};
/** How many revisions of the notebook copies (legacy sources) still hold `word` in their stored text. */
const notebookHolds = (word: string) => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(lower(payload),lower(?))>0").get(word) as { n: number }).n));
/** Per notebook copy whose stored text holds `word` (a neighbour line, never blanked): its chunk's versions as "state:reason" (reason = the
 * version's record tombstone). Each notebook of these rows is one chunk. */
const chunkVersions = (word: string) => peek(db => (db.prepare("SELECT DISTINCT source_id AS s FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(lower(payload),lower(?))>0").all(word) as Array<{ s: string }>)
  .map(({ s }) => (db.prepare("SELECT r.state||':'||coalesce((SELECT t.reason FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=r.id AND t.revision=r.version LIMIT 1),'none') AS v FROM memory_records r WHERE r.id>=? AND r.id<? ORDER BY r.version").all(`${s}:chunk:`, `${s}:chunk;`) as Array<{ v: string }>).map(row => row.v)));
/** The notebook copies (legacy source ids) of the given synthetic bots. */
const sourcesOf = (botIds: string[]) => peek(db => { const get = db.prepare("SELECT s.id FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id>='legacy:' AND s.id<'legacy;' AND json_extract(v.payload,'$.path') LIKE ?"); return botIds.map(id => String((get.get(`%/${id}/MEMORY.md`) as { id?: string } | undefined)?.id ?? "")); });
/** A digest of every notebook chunk row of the given sources (versions, states, text), to prove a Forget left them untouched. */
const chunkDigest = (ids: string[]) => peek(db => JSON.stringify(db.prepare("SELECT id,version,state,text FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND substr(id,1,instr(id,':chunk:')-1) IN (SELECT value FROM json_each(?)) ORDER BY id,version").all(JSON.stringify(ids))));
const legacyRows = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;'").get() as { n: number }).n));

let imports = 0;
/** Writes `notebook(i)` as MEMORY.md of `n` synthetic bots `<tag><i>` and imports them with the frozen 1.0.25 importer (in slices). */
const seedCopies = async (tag: string, n: number, notebook: (i: number) => string) => {
  const bots = Array.from({ length: n }, (_, i) => ({ id: `fx${tag}${i}` }));
  for (const [i, bot] of bots.entries()) {
    mkdirSync(join(fixture.info.dataDir, "workspaces", bot.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md"), notebook(i));
  }
  for (let at = 0; at < n; at += 20) {
    const slice = bots.slice(at, at + 20);
    // the importer keeps each preview 10 minutes and refuses a 21st (legacy-notebook-import.ts): a restart of the server clears them
    if (++imports >= 20) { await fixture.restart(); await secret(); imports = 1; }
    expect((await seedLegacyImport(fixture.info.dataDir, slice.map(bot => ({ kind: "bot" as const, botId: bot.id })), { bots: slice })).length).toBeGreaterThanOrEqual(slice.length);
  }
  return bots.map(bot => bot.id);
};
const remember = async (actionId: string, text: string) => (await api("POST", "/api/memory/action", { action: "remember", actionId, text })).record as { id: string };
const forget = async (kind: "record" | "source", id: string) => { await api("POST", "/api/memory/action", { action: "forget", kind, id }); await expect.poll(idle, { timeout: 30_000 }).toBe(true); };
/** One owner action whose answer the witness reads itself (W16/W17): true when the route answered 2xx. */
const acted = async (body: Record<string, unknown>) => (await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })).status < 300;
/** The newest version of a record id: its version, state and owner pin. */
const newest = (id: string) => peek(db => db.prepare("SELECT version,state,owner_pinned AS pin FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { version: number; state: string; pin: number });

type Row = { name: string; n: number; heading: string; forgotten: string; word: string; neighbours: [string, string]; how?: "record" | "source" | "kill" };
/** One row per heading shape of the ruling and trigger of the design. Each row its own words: a line key is global. The neighbours sit in
 * the forgotten line's own chunk (each notebook is one chunk, under 2048 bytes). */
const ROWS: Row[] = [
  { name: "W1 FERNHILL bare heading N=10", n: 10, heading: "# Fernhill", forgotten: "Fernhill", word: "fernhill", neighbours: ["alderquay", "birchmont"] },
  { name: "W1 FERNHILL bare heading N=1000", n: 1000, heading: "# Saltmere", forgotten: "Saltmere", word: "saltmere", neighbours: ["eskerholt", "faywick"] },
  { name: "W1 SOURCE bare heading, source Forget N=10", n: 10, heading: "# Kestrelholm", forgotten: "Kestrelholm", word: "kestrelholm", neighbours: ["glimmerton", "harrowdene"], how: "source" },
  { name: "W2 STEP1 coded heading N=10", n: 10, heading: "## Step 1", forgotten: "Step 1", word: "step 1", neighbours: ["corvelline", "dunmarrow"] },
  { name: "W2 STEP1 coded heading N=1000", n: 1000, heading: "## Step 2", forgotten: "Step 2", word: "step 2", neighbours: ["ivelbrook", "jessamyre"] },
  { name: "W3 PLAIN line with a digit N=10", n: 10, heading: "Gate code 4827 marshwick", forgotten: "Gate code 4827 marshwick", word: "marshwick", neighbours: ["kilnmoor", "lanternby"] },
  { name: "W6 KILL server killed after the Forget answers N=10", n: 10, heading: "# Hollowmere", forgotten: "Hollowmere", word: "hollowmere", neighbours: ["mirefold", "nettlebank"], how: "kill" },
];
/** The forgotten line between its two neighbours (P2: both stay recalled). */
const notebook = (row: Row) => `- ${row.neighbours[0]}: water the fern every third day.\n${row.heading}\n- ${row.neighbours[1]}: keep it out of direct sun.\n`;

posixOnly("q1026-forgetheadings option C: a Forget clears a line's words from every notebook copy and keeps the chunk's other lines", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    await secret();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(ROWS)("FORGETHEADINGS-C $name: Forget, then no notebook copy recalls the line and every copy recalls its neighbours", async (row) => {
    expect(Buffer.byteLength(notebook(row))).toBeLessThan(2048);
    await seedCopies(row.neighbours[0], row.n, () => notebook(row));
    // the owner's words through the owner's own route: a saved memory, or (SOURCE) a chat line captured as a memory source
    let target: { kind: "record" | "source"; id: string };
    if (row.how === "source") {
      const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
      const bot = (await api("POST", "/api/bots", { name: `Fixture ${row.neighbours[0]}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: row.forgotten });
      let id = "";
      await expect.poll(() => (id = peek(db => String((db.prepare("SELECT id FROM memory_sources WHERE id>=? AND id<? AND instr(lower(json_extract((SELECT payload FROM memory_source_versions v WHERE v.source_id=memory_sources.id ORDER BY revision DESC LIMIT 1),'$.text')),?)>0 LIMIT 1").get(`message:${bot.threadId}:`, `message:${bot.threadId};`, row.word) as { id?: string } | undefined)?.id ?? ""))), { timeout: 60_000 }).not.toBe("");
      target = { kind: "source", id };
    } else target = { kind: "record", id: (await remember(`fixture-${row.neighbours[0]}`, row.forgotten)).id };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);

    // preconditions, not the witness: every copy holds the line and its neighbours, and the owner recalls each of them from every copy
    expect(notebookHolds(row.word)).toBeGreaterThanOrEqual(row.n);
    expect(await recalled(row.word)).toBeGreaterThanOrEqual(row.n);
    expect({ a: await recalled(row.neighbours[0]), b: await recalled(row.neighbours[1]) }).toEqual({ a: row.n, b: row.n });

    // the owner's Forget, through the running server's route (POST /api/memory/action)
    await api("POST", "/api/memory/action", { action: "forget", kind: target.kind, id: target.id });
    if (row.how === "kill") {
      // W6: the server process is killed right after the Forget answered, before its receipts drain, and started again
      fixture.child.kill("SIGKILL");
      await fixture.restart();
      await secret();
    }
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);

    // WITNESS (bound (4)): the line's words are recalled from no notebook copy
    expect(await recalled(row.word), "forgotten line still recalled from a notebook copy").toBe(0);
    // WITNESS: and held by no stored revision (a restore or a re-chunk reads it)
    expect(notebookHolds(row.word), "forgotten line still in a stored notebook revision").toBe(0);
    // WITNESS (bound (2)): each neighbour line of the same chunk is still recalled from every copy (the chunk was not ended)
    expect({ a: await recalled(row.neighbours[0]), b: await recalled(row.neighbours[1]) }, "a neighbour line left with the forgotten line").toEqual({ a: row.n, b: row.n });
    // and per copy (D2): the version that held the line is deleted with a 'forgotten-copy' tombstone, the next version of the same chunk is active
    const versions = chunkVersions(row.neighbours[0]);
    expect(versions.length).toBe(row.n);
    for (const chunk of versions) expect(chunk, "chunk not replaced by V+1").toEqual(["deleted:forgotten-copy", "active:none"]);
  }, 900_000);

  // W4: the forgotten line crosses the 2048-byte chunk edge: both chunks are replaced from the blanked revision, both neighbours recalled
  it("FORGETHEADINGS-C W4 SPLIT: a forgotten line across a chunk edge leaves both chunks, their neighbours stay recalled", async () => {
    const line = "# Orrisvale 9 " + "q".repeat(60);
    const head = `- pellucidmoor: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const text = `${head}${pad}\n${line}\n- quenbrook: the second chunk's own line.\n`;
    const edge = Buffer.byteLength(`${head}${pad}\n`);
    expect(edge < 2048 && edge + Buffer.byteLength(line) > 2048).toBe(true);
    await seedCopies("split", 2, () => text);
    const record = await remember("fixture-split", line);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled("orrisvale")).toBeGreaterThanOrEqual(2);
    expect({ a: await recalled("pellucidmoor"), b: await recalled("quenbrook") }).toEqual({ a: 2, b: 2 });
    await forget("record", record.id);
    expect({ recalled: await recalled("orrisvale"), stored: notebookHolds("orrisvale") }, "a half of the split line is still there").toEqual({ recalled: 0, stored: 0 });
    expect({ a: await recalled("pellucidmoor"), b: await recalled("quenbrook") }, "a neighbour on either side of the edge left").toEqual({ a: 2, b: 2 });
  }, 300_000);

  // W5: N=1000 notebooks, 10 hold the line and 990 do not: those 990 are untouched, the Forget writes 2 versions per holding chunk
  it("FORGETHEADINGS-C W5 UNTOUCHED: a Forget over 1000 notebook copies changes only the 10 that hold the line", async () => {
    const ids = await seedCopies("untouched", 1000, i => i < 10 ? `- rookhaven: kept line ${i}.\n# Tamberlyn\n- sorrelby: kept line ${i}.\n` : `- rookhaven-other: kept line ${i}.\n# Notes ${i} umberfold\n`);
    const others = sourcesOf(ids.slice(10));
    expect(others.filter(Boolean).length).toBe(990);
    const record = await remember("fixture-untouched", "Tamberlyn");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const before = { digest: chunkDigest(others), rows: legacyRows() };
    await forget("record", record.id);
    expect({ recalled: await recalled("tamberlyn"), stored: notebookHolds("tamberlyn") }).toEqual({ recalled: 0, stored: 0 });
    expect({ a: await recalled("sorrelby"), b: (await recalled("umberfold")) }).toEqual({ a: 10, b: 990 });
    // the 990 copies: 0 rows changed; written versions: one V+1 per holding chunk (and V ended)
    expect(chunkDigest(others), "a notebook copy without the line was touched").toBe(before.digest);
    expect(legacyRows() - before.rows, "versions written are not one V+1 per holding chunk").toBe(10);
  }, 900_000);

  // W12/W13 (D7): the owner forgets notebook A's chunk, or notebook A itself: its lines leave every other notebook copy (B..), and B's own
  // lines stay recalled. A keeps no successor (its source or the chunk is forgotten).
  it.each([{ name: "W12 FROM-CHUNK", kind: "record" as const, tag: "fromchunk", heading: "# Wintermere", word: "wintermere" }, { name: "W13 FROM-NOTEBOOK", kind: "source" as const, tag: "fromnotebook", heading: "# Yarrowdell", word: "yarrowdell" }])("FORGETHEADINGS-C $name: forgetting a notebook copy's own chunk or source takes its lines out of every other copy", async (row) => {
    const [a, ...others] = await seedCopies(row.tag, 10, i => i === 0 ? `- ${row.tag}own: notebook A's own line.\n${row.heading}\n` : `- ${row.tag}left: kept line ${i}.\n${row.heading}\n- ${row.tag}right: kept line ${i}.\n`);
    const [source] = sourcesOf([a!]);
    expect(source).not.toBe("");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled(row.word)).toBeGreaterThanOrEqual(10);
    expect({ a: await recalled(`${row.tag}left`), b: await recalled(`${row.tag}right`) }).toEqual({ a: others.length, b: others.length });
    await forget(row.kind, row.kind === "record" ? `${source}:chunk:0` : source!);
    expect(await recalled(row.word), "a line of the forgotten notebook copy is still recalled from another copy").toBe(0);
    expect(notebookHolds(row.word), "a line of the forgotten notebook copy is still stored in another copy").toBe(0);
    expect({ a: await recalled(`${row.tag}left`), b: await recalled(`${row.tag}right`) }, "another copy's own line left").toEqual({ a: others.length, b: others.length });
  }, 300_000);

  // W10: a chunk whose only words are the forgotten line is ended, with no V+1 of spaces
  it("FORGETHEADINGS-C W10 ONLYLINE: a chunk holding only the forgotten line is ended with no next version", async () => {
    await seedCopies("onlyline", 3, () => "# Quillmere\n");
    const record = await remember("fixture-onlyline", "Quillmere");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled("quillmere")).toBeGreaterThanOrEqual(3);
    await forget("record", record.id);
    expect(await recalled("quillmere")).toBe(0);
    const sources = sourcesOf(["fxonlyline0", "fxonlyline1", "fxonlyline2"]);
    expect(sources.filter(Boolean).length).toBe(3);
    const chunks = peek(db => sources.map(id => (db.prepare("SELECT group_concat(state||':'||length(trim(text)),',') AS s FROM (SELECT state,text FROM memory_records WHERE id>=? AND id<? ORDER BY version)").get(`${id}:chunk:`, `${id}:chunk;`) as { s: string }).s));
    expect(chunks, "an active chunk of spaces was written").toEqual(["deleted:0", "deleted:0", "deleted:0"]);
  }, 300_000);

  // W11 GUARD: a rule, a bare mark and an empty line hold no words: forgetting them writes no line key and changes no notebook row
  it("FORGETHEADINGS-C W11 GUARD: forgetting a rule, a bare mark and an empty line keys nothing and changes no notebook copy", async () => {
    const ids = await seedCopies("guard", 3, i => `- tillingham: kept line ${i}.\n---\n#\n\`\`\`\n\n- ulverstone: kept line ${i}.\n`);
    const sources = sourcesOf(ids);
    expect(sources.filter(Boolean).length).toBe(3);
    const record = await remember("fixture-guard", "---\n#\n```\n\nvarrowick 31");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const keys = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='import' AND content_hash>='line:' AND content_hash<'line;'").get() as { n: number }).n));
    const before = { keys: keys(), digest: chunkDigest(sources), payloads: peek(db => JSON.stringify(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY source_id,revision").all(JSON.stringify(sources)))) };
    await forget("record", record.id);
    expect(keys() - before.keys, "a line with no words was keyed").toBe(1);
    expect({ digest: chunkDigest(sources) === before.digest, payloads: peek(db => JSON.stringify(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id IN (SELECT value FROM json_each(?)) ORDER BY source_id,revision").all(JSON.stringify(sources)))) === before.payloads }, "a notebook copy with only wordless lines in common was changed").toEqual({ digest: true, payloads: true });
    expect({ a: await recalled("tillingham"), b: await recalled("ulverstone") }).toEqual({ a: 3, b: 3 });
  }, 300_000);

  // W18-W20 (design r3 D12, MAIN-RULING :20083 (a)): a store as 1.0.25 left it. 1.0.25 keyed a forgotten plain line "Gate code 4827" and never
  // a heading with the same words (fd2ee97fef line-keys.ts:9), so its notebook copies kept "## Gate code 4827"; this build gives both one key.
  // The key row is written as that build's Forget wrote it (forget.ts, an 'import' tombstone line:sha256 in the owner's scope) AFTER the
  // copies are imported: no Forget of this build can leave the state (its own keys blank the heading), and the frozen importer leaves a keyed
  // line out. The trigger is the next owner Forget of something else, through the route: it applies the old key to every copy.
  const keyRows = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='import' AND content_hash>='line:' AND content_hash<'line;'").get() as { n: number }).n));
  const storeKeys = (scope: string, lines: string[]) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
    try {
      const put = db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'owner-forget',?)");
      db.exec("BEGIN IMMEDIATE");
      for (const line of lines) put.run(randomUUID(), scope, `line:${createHash("sha256").update(line).digest("hex")}`, Date.now());
      db.exec("COMMIT");
    } finally { db.close(); }
  };
  type OldKeyRow = { name: string; tag: string; plain: string; word: string; filler: number; trigger: string; ownKeys: boolean; family?: true };
  it.each<OldKeyRow>([
    { name: "W18 OLDKEY N=10", tag: "oldkey", plain: "Gate code 4827 wrenhallow", word: "wrenhallow", filler: 0, trigger: "Ospreyton parcel locker 61", ownKeys: true },
    { name: "W19 NOKEYS N=10", tag: "nokeys", plain: "Gate code 5938 yewcombe", word: "yewcombe", filler: 0, trigger: "Quayside bollard 83", ownKeys: false },
    { name: "W20 KEYS1000 N=10", tag: "keys1000", plain: "Gate code 6049 zennorbury", word: "zennorbury", filler: 999, trigger: "Pilchard harbour slip 72", ownKeys: true },
    // W21(e) (D12 once per commit): the trigger is a room's notes forgotten as a family (a chat thread's checkpoint, forget.ts family branch),
    // which keys nothing: the pass runs once, in the outer commit
    { name: "W21e FAMILY N=10", tag: "family", plain: "Gate code 7150 asherwold", word: "asherwold", filler: 0, trigger: "Rookery bench plaque 94", ownKeys: false, family: true },
  ])("FORGETHEADINGS-C $name: a line key an older build stored is applied by the next Forget of anything", async (row) => {
    const n = 10, neighbours = [`${row.tag}left`, `${row.tag}right`];
    await seedCopies(row.tag, n, i => `- ${neighbours[0]}: kept line ${i}.\n## ${row.plain}\n- ${neighbours[1]}: kept line ${i}.\n`);
    const trigger = await remember(`fixture-${row.tag}`, row.trigger);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // W19: the trigger is forgotten once now, so the trigger below forgets a record whose words are already gone: a Forget that keys nothing
    // (every remembered text holds a word, authority.ts:637, so a first record Forget always keys a line)
    if (!row.ownKeys && !row.family) await forget("record", trigger.id);
    // W21(e): a chat turn with a bot gives its thread a checkpoint (the room's notes), a family the owner forgets whole
    let notes = "";
    if (row.family) {
      const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
      const bot = (await api("POST", "/api/bots", { name: `Fixture ${row.tag}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Rookery bench plaque note for the room" });
      await expect.poll(() => (notes = peek(db => String((db.prepare("SELECT h.record_id AS id FROM memory_checkpoint_heads h JOIN memory_records r ON r.id=h.record_id AND r.version=h.record_version WHERE h.thread_id=? AND h.state='active' AND r.state='active' LIMIT 1").get(bot.threadId) as { id?: string } | undefined)?.id ?? ""))), { timeout: 60_000 }).not.toBe("");
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    }
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(trigger.id) as { s: string }).s));
    const before = keyRows();
    storeKeys(scope, [row.plain, ...Array.from({ length: row.filler }, (_, i) => `${row.tag} filler key line ${i}`)]);
    // preconditions, not the witness: the stored keys are there, and every copy recalls the heading and its neighbours
    expect(keyRows() - before).toBe(1 + row.filler);
    expect(notebookHolds(row.word)).toBeGreaterThanOrEqual(n);
    expect(await recalled(row.word)).toBeGreaterThanOrEqual(n);
    expect({ a: await recalled(neighbours[0]), b: await recalled(neighbours[1]) }).toEqual({ a: n, b: n });
    const keysBefore = keyRows();
    // the trigger: the owner forgets something else through the running server's route (W19: forgets that record's version, words already gone,
    // which keys nothing; a second whole-record Forget is answered without one, settings.ts "a second tap")
    if (row.family) await forget("record", notes);
    else if (row.ownKeys) await forget("record", trigger.id);
    else {
      const version = peek(db => Number((db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(trigger.id) as { v: number }).v));
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: trigger.id, revision: version });
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    }
    expect(keyRows() - keysBefore, "the trigger Forget's own keys").toBe(row.ownKeys ? 1 : 0);
    // WITNESS (D12): the heading an older build's key names is recalled from no notebook copy and held by no stored revision
    expect(await recalled(row.word), "a heading an older build's line key names is still recalled after the next Forget").toBe(0);
    expect(notebookHolds(row.word), "a heading an older build's line key names is still in a stored notebook revision").toBe(0);
    // and the chunk is replaced, not ended: its other lines stay recalled from every copy
    expect({ a: await recalled(neighbours[0]), b: await recalled(neighbours[1]) }, "a neighbour line left with the heading").toEqual({ a: n, b: n });
    for (const chunk of chunkVersions(neighbours[0])) expect(chunk, "chunk not replaced by V+1").toEqual(["deleted:forgotten-copy", "active:none"]);
  }, 300_000);

  // W21 START (design r3 D11, MAIN-RULING :20083 open question): the W18 store (a key 1.0.25 stored, a heading with its words in N=10 copies)
  // and NO Forget: the server is stopped and started again, and the open applies the key before it serves (a). A second start finds nothing
  // to do and writes nothing (b): no record or tombstone row, no epoch move, no notebook payload changed.
  it("FORGETHEADINGS-C W21 START: a line key an older build stored is applied at the next start with no Forget, and a second start writes nothing", async () => {
    const n = 10, plain = "Gate code 8261 bramblecote", word = "bramblecote", neighbours = ["startpassleft", "startpassright"];
    const [first] = sourcesOf(await seedCopies("startpass", n, i => `- ${neighbours[0]}: kept line ${i}.\n## ${plain}\n- ${neighbours[1]}: kept line ${i}.\n`));
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    storeKeys(peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(`${first}:chunk:0`) as { s: string }).s)), [plain]);
    // preconditions, not the witness: the key is stored and every copy recalls the heading and its neighbours
    expect(notebookHolds(word)).toBeGreaterThanOrEqual(n);
    expect(await recalled(word)).toBeGreaterThanOrEqual(n);
    expect({ a: await recalled(neighbours[0]), b: await recalled(neighbours[1]) }).toEqual({ a: n, b: n });
    // the trigger: stop and start; the first requests after it are the reads below
    await fixture.restart();
    await secret();
    // WITNESS (D11 a): the heading leaves every copy at the start, the chunk is replaced and its other lines stay recalled
    expect(await recalled(word), "a heading an older build's line key names is still recalled after a start").toBe(0);
    expect(notebookHolds(word), "a heading an older build's line key names is still in a stored notebook revision after a start").toBe(0);
    expect({ a: await recalled(neighbours[0]), b: await recalled(neighbours[1]) }, "a neighbour line left with the heading at the start").toEqual({ a: n, b: n });
    for (const chunk of chunkVersions(neighbours[0])) expect(chunk, "chunk not replaced by V+1 at the start").toEqual(["deleted:forgotten-copy", "active:none"]);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const state = () => peek(db => JSON.stringify(db.prepare("SELECT (SELECT max(rowid) FROM memory_records) AS records,(SELECT max(rowid) FROM memory_tombstones) AS tombstones,(SELECT deletion_epoch FROM memory_meta WHERE id=1) AS epoch,(SELECT group_concat(payload,char(10)) FROM (SELECT payload FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' ORDER BY source_id,revision)) AS payloads").get()));
    const settled = state();
    await fixture.restart();
    await secret();
    // WITNESS (D11 b): a second start writes nothing
    expect(state(), "a second start wrote rows, moved the epoch or changed a notebook copy").toBe(settled);
  }, 300_000);

  // W22 EDITED (was r7 "W18 EDITED"; ASTRA pre-check r7 on D7): the owner corrects notebook A's chunk with new words, then forgets that version: the new words leave
  // every other notebook copy that holds them (the edited version keeps the old chunk's evidence, so its cited bytes do not hold them)
  it("FORGETHEADINGS-C W22 EDITED: forgetting an edited notebook chunk takes its new words out of every other copy", async () => {
    const [a, ...others] = await seedCopies("edited", 6, i => i === 0 ? "- editedown: notebook A's own line.\n" : `- editedleft: kept line ${i}.\nBrackenford gate 77\n- editedright: kept line ${i}.\n`);
    const [source] = sourcesOf([a!]);
    const id = `${source}:chunk:0`;
    const version = peek(db => Number((db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(id) as { v: number }).v));
    await api("POST", "/api/memory/action", { action: "correct", id, version, text: "Brackenford gate 77" });
    const edited = peek(db => Number((db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(id) as { v: number }).v));
    expect(edited).toBeGreaterThan(version);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled("brackenford")).toBeGreaterThanOrEqual(others.length);
    await forget("record", id);
    expect(await recalled("brackenford"), "an edited chunk's new words are still recalled from another copy").toBe(0);
    expect({ a: await recalled("editedleft"), b: await recalled("editedright") }, "another copy's own line left").toEqual({ a: others.length, b: others.length });
  }, 300_000);

  // W23 EDITED ELSEWHERE (was r7 "W18b"; ASTRA pre-check r7 pass 2): the owner corrects notebook A's chunk to a line no stored notebook revision holds, then
  // forgets a saved memory with that line: the edited chunk version (its evidence cites the old bytes) is ended too
  it("FORGETHEADINGS-C W23 EDITED ELSEWHERE: a Forget ends an edited notebook chunk whose own text holds the forgotten line", async () => {
    const [a] = await seedCopies("editelse", 1, () => "- editelseown: notebook A's own line.\n");
    const [source] = sourcesOf([a!]);
    const id = `${source}:chunk:0`;
    const version = peek(db => Number((db.prepare("SELECT max(version) AS v FROM memory_records WHERE id=?").get(id) as { v: number }).v));
    await api("POST", "/api/memory/action", { action: "correct", id, version, text: "Ravensholt gate 55" });
    const record = await remember("fixture-editelse", "Ravensholt gate 55");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled("ravensholt")).toBeGreaterThanOrEqual(2);
    await forget("record", record.id);
    expect(await recalled("ravensholt"), "an edited notebook chunk still recalls the forgotten line").toBe(0);
  }, 300_000);

  // W15 COPY (D8, ASTRA r7 promoted-copy High; MAIN :20083 (c); a plain line with a digit, as W16): the owner used Copy to on notebook A's
  // chunk, then Copy to on that copy, and corrected notebook B's chunk and a Copy to copy of it to words of their own; the line Forget ends both copies whole (they
  // hold the line), in recall at once and in memory-index.db after the drain, keeps both corrections (r7 D23), and keeps each copy's other line in
  // a successor version (FORGET-DESIGN-1222 C2, :71 per version)
  it("FORGETHEADINGS-C W15 COPY: a Copy to copy of a notebook chunk leaves with the forgotten line, an owner correction without it stays", async () => {
    const chunks = sourcesOf(await seedCopies("copy", 2, i => `- quillmarsh: kept line ${i}.\nDock code 7714 orrinsby\n`)).map(id => `${id}:chunk:0`);
    const scopeOf = (id: string) => peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(id) as { s: string }).s));
    const other = (not: string) => peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(not) as { id: string }).id));
    const copy = (await api("POST", "/api/memory/action", { action: "promote", id: chunks[0], version: newest(chunks[0]!).version, scopeId: other(scopeOf(chunks[0]!)) })).record as { id: string; version: number };
    const deeper = (await api("POST", "/api/memory/action", { action: "promote", id: copy.id, version: copy.version, scopeId: scopeOf(chunks[0]!) })).record as { id: string; version: number };
    const copyB = (await api("POST", "/api/memory/action", { action: "promote", id: chunks[1], version: newest(chunks[1]!).version, scopeId: other(scopeOf(chunks[1]!)) })).record as { id: string; version: number };
    await api("POST", "/api/memory/action", { action: "correct", id: copyB.id, version: copyB.version, text: "- tallowfen: the owner's own words." });
    await api("POST", "/api/memory/action", { action: "correct", id: chunks[1], version: newest(chunks[1]!).version, text: "- tarnwell: the owner's own words." });
    const record = await remember("fixture-copy", "Dock code 7714 orrinsby");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const index = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "memory-index.db"), { readOnly: true, timeout: 15_000 }); try {
      return { entries: Number((db.prepare("SELECT count(*) AS n FROM entries WHERE (id=? AND version=?) OR (id=? AND version=?)").get(copy.id, copy.version, deeper.id, deeper.version) as { n: number }).n), lexical: Number((db.prepare("SELECT count(*) AS n FROM lexical WHERE lexical MATCH 'orrinsby'").get() as { n: number }).n) };
    } finally { db.close(); } };
    await expect.poll(() => index().entries, { timeout: 60_000 }).toBe(2);
    expect({ chunk: await recalled("tarnwell"), copy: await recalled("tallowfen") }).toEqual({ chunk: 1, copy: 1 });
    await forget("record", record.id);
    expect(await recalled("orrinsby"), "a Copy to copy of a notebook chunk still recalls the forgotten line").toBe(0);
    expect({ chunk: await recalled("tarnwell"), copy: await recalled("tallowfen") }, "an owner correction without the line was lost").toEqual({ chunk: 1, copy: 1 });
    // FORGET-DESIGN-1222 :71 (per version): each copy version holding the line ends ('deleted', ''); the id's newest version holds no
    // forgotten word and exactly the copy's other line (C2: only the matched line leaves)
    await expect.poll(() => peek(db => db.prepare("SELECT id,state,text FROM memory_records WHERE (id=? AND version=?) OR (id=? AND version=?) ORDER BY id").all(copy.id, copy.version, deeper.id, deeper.version).map(row => ({ ...row }))), { timeout: 60_000 })
      .toEqual([copy.id, deeper.id].sort().map(id => ({ id, state: "deleted", text: "" })));
    expect([copy.id, deeper.id].map(id => peek(db => ({ ...db.prepare("SELECT state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) }))), "a Copy to copy lost its other line, or kept the forgotten one")
      .toEqual([0, 1].map(() => ({ state: "active", text: "- quillmarsh: kept line 0.\n" })));
    await expect.poll(index, { timeout: 60_000, message: "memory-index.db still holds a Copy to copy of the forgotten line" }).toEqual({ entries: 0, lexical: 0 });
  }, 300_000);

  // W16 PIN (D2 pin, D9; a plain line with a digit, which every build keys, so the base run reaches the pin): the owner pinned the notebook chunk for a kept line; the line Forget hands that pin to the chunk's successor, and the
  // owner can unpin and pin the successor again, edit it and Copy it to another audience (the guard tests the version acted on, not the id)
  it("FORGETHEADINGS-C W16 PIN: a pinned notebook chunk keeps its pin on its successor, and the owner can pin, edit and copy the successor", async () => {
    const chunks = sourcesOf(await seedCopies("pin", 3, i => `- wyndhollow: kept line ${i}.\nLocker code 3391 zennorbeck\n- yewcastle: kept line ${i}.\n`)).map(id => `${id}:chunk:0`);
    expect(chunks.filter(id => id !== ":chunk:0").length).toBe(3);
    for (const id of chunks) await api("POST", "/api/memory/action", { action: "pin", id, version: newest(id).version, pinned: true });
    const scopeId = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>(SELECT scope_id FROM memory_records WHERE id=? LIMIT 1) AND kind<>'conversation' LIMIT 1").get(chunks[2]) as { id: string }).id));
    const record = await remember("fixture-pin", "Locker code 3391 zennorbeck");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(chunks.map(id => newest(id).pin)).toEqual([1, 1, 1]);
    expect(await recalled("zennorbeck")).toBeGreaterThanOrEqual(3);
    await forget("record", record.id);
    expect(await recalled("zennorbeck"), "forgotten line still recalled from a pinned notebook copy").toBe(0);
    // WITNESS (D2): each chunk's successor is live and still pinned
    expect(chunks.map(id => ({ state: newest(id).state, pin: newest(id).pin })), "the successor lost the owner's pin").toEqual(chunks.map(() => ({ state: "active", pin: 1 })));
    expect(await acted({ action: "pin", id: chunks[0], version: newest(chunks[0]!).version, pinned: false })).toBe(true);
    // WITNESS (D9): the owner's pin, edit and Copy to on the successor are answered, not refused as forgotten
    expect({
      pin: await acted({ action: "pin", id: chunks[0], version: newest(chunks[0]!).version, pinned: true }),
      edit: await acted({ action: "correct", id: chunks[1], version: newest(chunks[1]!).version, text: "- wyndhollow: kept line, edited.\n- yewcastle: kept line, edited." }),
      copy: await acted({ action: "promote", id: chunks[2], version: newest(chunks[2]!).version, scopeId }),
    }, "an owner action on the chunk's successor was refused").toEqual({ pin: true, edit: true, copy: true });
    expect(await recalled("zennorbeck")).toBe(0);
  }, 300_000);

  // W17 ARCHIVED (D2 state, D9; a plain line with a digit, as W16): the owner archived the notebook chunk; the line Forget's successor stays archived (not made active), and
  // restoring it from the archive brings back the kept lines without the forgotten one
  it("FORGETHEADINGS-C W17 ARCHIVED: an archived notebook chunk's successor stays archived and restoring it recalls the kept lines", async () => {
    const chunks = sourcesOf(await seedCopies("archived", 3, i => `- abbotsmire: kept line ${i}.\nShed code 2284 brackenrigg\n- coldharbour: kept line ${i}.\n`)).map(id => `${id}:chunk:0`);
    expect(chunks.filter(id => id !== ":chunk:0").length).toBe(3);
    for (const id of chunks) await api("POST", "/api/memory/action", { action: "archive", id, version: newest(id).version });
    const record = await remember("fixture-archived", "Shed code 2284 brackenrigg");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(chunks.map(id => newest(id).state)).toEqual(["archived", "archived", "archived"]);
    await forget("record", record.id);
    expect({ recalled: await recalled("brackenrigg"), stored: notebookHolds("brackenrigg") }, "forgotten line still in an archived notebook copy").toEqual({ recalled: 0, stored: 0 });
    // WITNESS (D2): each chunk's successor is archived, as V was
    expect(chunks.map(id => newest(id).state), "the successor of an archived chunk is not archived").toEqual(["archived", "archived", "archived"]);
    // WITNESS (D9): the owner restores each successor from the archive
    const restored: boolean[] = [];
    for (const id of chunks) restored.push(await acted({ action: "restore-archive", id, version: newest(id).version }));
    expect(restored, "the owner cannot restore the kept lines of an archived chunk").toEqual([true, true, true]);
    await expect.poll(async () => ({ a: await recalled("abbotsmire"), b: await recalled("coldharbour"), gone: await recalled("brackenrigg") }), { timeout: 30_000 }).toEqual({ a: 3, b: 3, gone: 0 });
  }, 300_000);

  // W14 EDGE-LINE (D7, FABLE 943e Medium): the owner forgets notebook A's second chunk, which starts mid-line (the line crosses A's 2048-byte
  // chunk edge); the chunk keys the WHOLE line it rests on, not its cut record text, so every other copy (B..) loses the whole line
  it("FORGETHEADINGS-C W14 EDGE-LINE: forgetting a chunk that starts mid-line takes the whole line out of every other copy", async () => {
    const line = "Tidewell lantern 77 " + "r".repeat(60);
    const head = `- edgelineown: notebook A's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const edge = Buffer.byteLength(`${head}${pad}\n`);
    expect(edge < 2048 && edge + Buffer.byteLength(line) > 2048).toBe(true);
    const [a, ...others] = await seedCopies("edgeline", 4, i => i === 0 ? `${head}${pad}\n${line}\n- edgelinetail: A's last line.\n` : `- edgelineleft: kept line ${i}.\n${line}\n- edgelineright: kept line ${i}.\n`);
    const [source] = sourcesOf([a!]);
    expect(source).not.toBe("");
    // precondition: A's second chunk starts inside the line, after its first words
    expect(peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(`${source}:chunk:1`) as { text?: string } | undefined)?.text ?? "")).includes("tidewell")).toBe(false);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(await recalled("tidewell")).toBeGreaterThanOrEqual(others.length);
    await forget("record", `${source}:chunk:1`);
    // WITNESS (D7): the whole line, its first words included, leaves every other copy; their own lines stay
    expect(await recalled("tidewell"), "the start of a line cut by the chunk edge is still recalled from another copy").toBe(0);
    expect({ a: await recalled("edgelineleft"), b: await recalled("edgelineright") }, "another copy's own line left").toEqual({ a: others.length, b: others.length });
  }, 300_000);

  // W15b FRAGMENT (D8, ASTRA c934153a17 High): the forgotten line crosses the notebook's chunk edge, so each chunk holds only a fragment of it
  // (no line key of its own); the owner used Copy to on both chunks, Copy to on the second copy, and Copy to then a correction to words of
  // their own; the line Forget ends every copy that is a verbatim piece of an ended chunk overlapping the line, and keeps the rest (r7 D23)
  it("FORGETHEADINGS-C W15b FRAGMENT: a Copy to copy of a chunk holding a fragment of a forgotten line leaves with it, a correction stays", async () => {
    const line = "Brindlecove 9 wharfsong ssssssssss marrowlight " + "t".repeat(50);
    const head = `- kelpstone: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const edge = Buffer.byteLength(`${head}${pad}\n`);
    expect(edge < 2048 && edge + Buffer.byteLength(line) > 2048).toBe(true);
    const [source] = sourcesOf(await seedCopies("fragment", 1, () => `${head}${pad}\n${line}\n- furrowvane: the second chunk's own line.\n`));
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`];
    const textOf = (id: string) => peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { text?: string } | undefined)?.text ?? "").toLowerCase());
    // precondition: each chunk holds a fragment only (the first words in chunk 0, the last in chunk 1)
    expect({ a: textOf(chunks[0]!).includes("wharfsong") && !textOf(chunks[0]!).includes("marrowlight"), b: textOf(chunks[1]!).includes("marrowlight") && !textOf(chunks[1]!).includes("brindlecove") }).toEqual({ a: true, b: true });
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
    const other = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(scope) as { id: string }).id));
    const promote = async (id: string, version: number, scopeId: string) => (await api("POST", "/api/memory/action", { action: "promote", id, version, scopeId })).record as { id: string; version: number };
    const copyA = await promote(chunks[0]!, newest(chunks[0]!).version, other);
    const copyB = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    const deeper = await promote(copyB.id, copyB.version, scope);
    const owned = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: owned.id, version: owned.version, text: "- sablecrest: the owner's own words." });
    // two more copies corrected to a verbatim piece of the chunk (as a bring-in excerpt is): one off the line stays, one of the fragment goes
    const kept = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: kept.id, version: kept.version, text: "- furrowvane: the second chunk's own line." });
    const excerpt = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: excerpt.id, version: excerpt.version, text: `marrowlight ${"t".repeat(20)}` });
    // an owner correction of a copy of ANOTHER notebook's chunk whose words happen to be a piece of the line: its root is not this line's
    // chunk, so it stays (ASTRA 2966950780: pieces are compared with the record's own root only)
    const [otherSource] = sourcesOf(await seedCopies("fragother", 1, () => "- loamridge: another notebook's own line.\n"));
    const foreign = await promote(`${otherSource}:chunk:0`, newest(`${otherSource}:chunk:0`).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: foreign.id, version: foreign.version, text: "marrow" });
    const record = await remember("fixture-fragment", line);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // which records search returns for a word (id, version, text start): the witness names what is still recalled
    const who = async (word: string) => { const out: string[] = []; let cursor: string | undefined;
      for (let page = 0; page < 50; page++) { const value = await api("POST", "/api/memory/action", { action: "list", query: word, view: "search", ...(cursor ? { cursor } : {}) });
        for (const row of value.records as Array<{ id: string; version: number; text?: string }>) if (String(row.text ?? "").toLowerCase().includes(word)) out.push(`${row.id}@${row.version}:${String(row.text).slice(0, 40)}`);
        if (!value.nextCursor || value.nextCursor === cursor) break; cursor = value.nextCursor; }
      return out.sort(); };
    await expect.poll(async () => ({ first: await recalled("wharfsong") >= 3, last: await recalled("marrowlight") >= 5, own: await recalled("sablecrest") }), { timeout: 60_000 })
      .toEqual({ first: true, last: true, own: 1 });
    const before = { first: await who("wharfsong"), last: await who("marrowlight") };
    const copied = Object.fromEntries([copyA, copyB, deeper].map(copy => [copy.id, peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(copy.id, copy.version) as { text: string }).text))]));
    await forget("record", record.id);
    // WITNESS (D8 fragment): no copy of either fragment is recalled; the owner's correction and the notebook's own lines stay
    expect({ first: await who("wharfsong"), last: await who("marrowlight") }, `a Copy to copy of a chunk holding a fragment of the forgotten line still recalls it (before: ${JSON.stringify(before)})`).toEqual({ first: [], last: [] });
    expect(await recalled("sablecrest"), "an owner correction of a fragment copy was lost").toBe(1);
    expect(newest(foreign.id), "an owner correction of another notebook's copy was ended by a piece of this line").toMatchObject({ version: 2, state: "active" });
    // FORGET-DESIGN-1222 :71 (per version; ASTRA r4 High 1): each copy version holding a fragment ends ('deleted', ''); the id's newest version
    // holds no forgotten word and exactly the copy's other lines (the notebook chunk, its Copy to copies and the copy of a copy each keep theirs)
    expect({ a: await recalled("kelpstone"), b: await recalled("furrowvane") }, "a notebook line on either side of the edge, or a copied piece off the line, left").toEqual({ a: 2, b: 4 });
    expect(peek(db => db.prepare("SELECT id,state,text FROM memory_records WHERE version=1 AND id IN (?,?,?) ORDER BY id").all(copyA.id, copyB.id, deeper.id).map(row => ({ ...row }))))
      .toEqual([copyA.id, copyB.id, deeper.id].sort().map(id => ({ id, state: "deleted", text: "" })));
    expect([copyA, copyB, deeper].map(copy => peek(db => ({ ...db.prepare("SELECT state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(copy.id) }))), "a fragment copy lost its other lines, or kept the fragment")
      .toEqual([copyA, copyB, deeper].map(copy => ({ state: "active", text: copied[copy.id]!.split("\n").filter(l => !/wharfsong|marrowlight|brindlecove/i.test(l)).join("\n") })));
  }, 300_000);

  /** The older build's Forget of `line`, as v1.0.25 forget.ts wrote it: the key stored, the notebook's newest revision blanked, each chunk
   * version overlapping the line ended with text '' and a 'forgotten-copy' tombstone (a precondition, never the witness). */
  const oldLineForget = (scope: string, source: string, chunks: string[], line: string, ended: number | null = 3) => {
    storeKeys(scope, [line]);
    { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
      try {
        db.exec("BEGIN IMMEDIATE");
        const row = db.prepare("SELECT revision,payload FROM memory_source_versions WHERE source_id=? ORDER BY revision DESC LIMIT 1").get(source) as { revision: number; payload: string };
        const stored = JSON.parse(row.payload) as { text: string }; let at = 0; const ranges: Array<[number, number]> = [];
        stored.text = stored.text.split("\n").map(l => { const from = at; at += Buffer.byteLength(l) + 1; if (l.trim() !== line) return l; ranges.push([from, from + Buffer.byteLength(l)]); return " ".repeat(Buffer.byteLength(l)); }).join("\n");
        db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(JSON.stringify(stored), source, row.revision);
        for (const chunk of db.prepare("SELECT r.id,r.version,e.start_byte AS b,e.end_byte AS e FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id IN (?,?,?) AND r.text!='' AND e.source_id=? AND e.source_revision=?").all(chunks[0], chunks[1], chunks[2], source, row.revision) as Array<{ id: string; version: number; b: number; e: number }>) {
          if (!ranges.some(([from, to]) => from < chunk.e && chunk.b < to)) continue;
          db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'forgotten-copy',?)").run(randomUUID(), chunk.id, chunk.version, Date.now());
          db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(chunk.id, chunk.version);
        }
        db.exec("COMMIT");
      } finally { db.close(); } }
    if (ended !== null) expect(peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records WHERE id IN (?,?,?) AND text='' AND state='deleted'").get(chunks[0], chunks[1], chunks[2]) as { n: number }).n))).toBe(ended);
  };

  // W15c FRAGMENT UPGRADE (ASTRA r12 pre-check High): the store a shipped v1.0.25 line Forget left (forget.ts there: the line key stored, every
  // notebook revision blanked, each chunk version overlapping the line ended with text '' and a 'forgotten-copy' tombstone) while Copy to copies
  // of the line's chunks kept their fragments; the line is longer than a chunk, so chunk 1 is all forgotten line (ASTRA r12 pass 2); the next
  // start (D11, no Forget) ends every whole copy and keeps the owner's corrections, also those the blanked cut would fit (FABLE :20578)
  it("FORGETHEADINGS-C W15c FRAGMENT UPGRADE: a fragment copy an older build's line Forget left is ended at the next start, corrections stay", async () => {
    const line = `Quarrymist 4 lanternhook ${"t".repeat(2200)} vellumtide`;
    const head = `- cobblefen: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const [source] = sourcesOf(await seedCopies("fragold", 1, () => `${head}${pad}\n${line}\n- dunmarrow: the second chunk's own line.\n`));
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`, `${source}:chunk:2`];
    const textOf = (id: string) => peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { text?: string } | undefined)?.text ?? ""));
    // precondition: chunk 1 is all forgotten line, chunk 2 holds the line's end and the kept line
    expect({ mid: /^t+$/.test(textOf(chunks[1]!)), tail: textOf(chunks[2]!).includes("vellumtide") && textOf(chunks[2]!).includes("dunmarrow") }).toEqual({ mid: true, tail: true });
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
    const other = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(scope) as { id: string }).id));
    const promote = async (id: string, version: number, scopeId: string) => (await api("POST", "/api/memory/action", { action: "promote", id, version, scopeId })).record as { id: string; version: number };
    const copyA = await promote(chunks[0]!, newest(chunks[0]!).version, other);
    const copyB = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    const deeper = await promote(copyB.id, copyB.version, scope);
    const copyMid = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    const owned = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: owned.id, version: owned.version, text: "- marlpenny: the owner's own words." });
    // owner corrections (version 2, FABLE :20578): one keeps the neighbour line and puts new words where the forgotten ones were, one is a
    // single line of exactly the all-line chunk's length; both are the owner's words and stay (the bring-in pieces are W15d)
    const nbr = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: nbr.id, version: nbr.version, text: "zzzz brightoak\n- dunmarrow: the second chunk's own line." });
    const exact = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: exact.id, version: exact.version, text: `- quillmere ${"q".repeat(Buffer.byteLength(textOf(chunks[1]!)) - 12)}` });
    // Copy to of that correction: a version 1 whose chain holds an owner edit, so the owner's words again (never byte-matched)
    const exactCopy = await promote(exact.id, newest(exact.id).version, scope);
    const kept = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    await api("POST", "/api/memory/action", { action: "correct", id: kept.id, version: kept.version, text: "- dunmarrow: the second chunk's own line." });
    // a correction proposal (routes.ts:206-208: version 1 of a new id that supersedes the copy) keeping the neighbour line with new words
    const proposal = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => ({ first: await recalled("lanternhook") >= 2, last: await recalled("vellumtide") >= 4, own: await recalled("marlpenny"), nbr: await recalled("brightoak"), exact: await recalled("quillmere") }), { timeout: 60_000 })
      .toEqual({ first: true, last: true, own: 1, nbr: 1, exact: 2 });
    { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
      try { db.prepare("UPDATE memory_records SET text=?,supersedes_id=? WHERE id=? AND version=1").run("zzzz wrenmallow\n- dunmarrow: the second chunk's own line.", copyB.id, proposal.id); } finally { db.close(); } }
    const copied = Object.fromEntries([copyA, copyB, deeper, copyMid].map(copy => [copy.id, peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(copy.id, copy.version) as { text: string }).text))]));
    oldLineForget(scope, source!, chunks, line);
    await fixture.restart();
    await secret();
    const who = async (word: string) => { const out: string[] = []; let cursor: string | undefined;
      for (let page = 0; page < 50; page++) { const value = await api("POST", "/api/memory/action", { action: "list", query: word, view: "search", ...(cursor ? { cursor } : {}) });
        for (const row of value.records as Array<{ id: string; version: number; text?: string }>) if (String(row.text ?? "").toLowerCase().includes(word)) out.push(`${row.id}@${row.version}:${String(row.text).slice(0, 40)}`);
        if (!value.nextCursor || value.nextCursor === cursor) break; cursor = value.nextCursor; }
      return out.sort(); };
    // WITNESS (D8 fragment at the start): no whole copy of either line-ended chunk is recalled; both corrections stay
    expect({ first: await who("lanternhook"), last: await who("vellumtide") }, "a Copy to copy of a chunk an older build's line Forget ended still recalls a fragment of the line").toEqual({ first: [], last: [] });
    expect({ own: (await who("marlpenny")).filter(e => e.startsWith(`${owned.id}@`)).length, kept: (await who("dunmarrow")).filter(e => e.startsWith(`${kept.id}@`)).length }, "an owner correction of a copy was lost at the start").toEqual({ own: 1, kept: 1 });
    // WITNESS (FABLE :20578, owner data loss): an owner correction is never byte-matched against the blanked cut
    expect({ nbr: (await who("brightoak")).filter(e => e.startsWith(`${nbr.id}@`)).length, exact: (await who("quillmere")).filter(e => e.startsWith(`${exact.id}@`)).length, proposal: peek(db => String((db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(proposal.id) as { state: string }).state)), exactCopy: (await who("quillmere")).filter(e => e.startsWith(`${exactCopy.id}@`)).length }, "an owner correction that keeps the neighbour line, or is one line of the chunk's length, or a correction proposal, or a Copy to of a correction, was ended at the start").toEqual({ nbr: 1, exact: 1, proposal: "active", exactCopy: 1 });
    // FORGET-DESIGN-1222 :71 (per version; ASTRA r4 High 1): each copy version on the line ends ('deleted', ''); the id's newest version holds
    // no forgotten byte and exactly the copy's other lines; the copy of the all-line chunk has none left and ends with no successor
    expect(peek(db => db.prepare("SELECT id,state,text FROM memory_records WHERE version=1 AND id IN (?,?,?,?) ORDER BY id").all(copyA.id, copyB.id, deeper.id, copyMid.id).map(row => ({ ...row }))), "a whole copy of a chunk that is all forgotten line was left")
      .toEqual([copyA.id, copyB.id, deeper.id, copyMid.id].sort().map(id => ({ id, state: "deleted", text: "" })));
    expect([copyA, copyB, deeper, copyMid].map(copy => peek(db => ({ ...db.prepare("SELECT version,state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(copy.id) }))), "a fragment copy lost its other lines, or kept a forgotten byte")
      .toEqual([copyA, copyB, deeper].map(copy => ({ version: 2, state: "active", text: copied[copy.id]!.split("\n").filter(l => !/quarrymist|lanternhook|vellumtide|tttttttttt/i.test(l)).join("\n") })).concat([{ version: 1, state: "deleted", text: "" }]));
  }, 300_000);

  // W15d BRING-IN UPGRADE (ASTRA r12 pass 3 / FABLE :20578 carried High, bring-in.ts:166): after the same v1.0.25 line Forget, machine copies
  // (a version 1 under a new id, as Copy to and bring-in write them) hold what bring-in stores: a 1000-char cut of the chunk that is all
  // forgotten line (no kept byte, shorter than the chunk) and an excerpt across the line's end and the kept line; the next start ends both and
  // keeps a copy of the kept line alone. The copies are made by Copy to on the route; their text is then set to what bring-in.ts:166 stores
  // (trim, cut at BRING_IN_MAX_CHARS, or the excerpt), because the bring-in route needs a running bot turn in a project (declared in NEXT.md).
  it("FORGETHEADINGS-C W15d BRING-IN UPGRADE: a bring-in cut of an all-line chunk and an excerpt over the line end leave at the next start", async () => {
    const line = `Bracklewynd 6 sorrelgate ${"t".repeat(2200)} hollowfinch`;
    const head = `- gorsemere: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const [source] = sourcesOf(await seedCopies("bringold", 1, () => `${head}${pad}\n${line}\n- pellbrook: the second chunk's own line.\n`));
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`, `${source}:chunk:2`];
    const textOf = (id: string) => peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { text?: string } | undefined)?.text ?? ""));
    expect({ mid: /^t+$/.test(textOf(chunks[1]!)) && textOf(chunks[1]!).length > 1000, tail: textOf(chunks[2]!).includes("hollowfinch\n- pellbrook: the second") }).toEqual({ mid: true, tail: true });
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
    const other = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(scope) as { id: string }).id));
    const promote = async (id: string, version: number, scopeId: string) => (await api("POST", "/api/memory/action", { action: "promote", id, version, scopeId })).record as { id: string; version: number };
    const cut = await promote(chunks[1]!, newest(chunks[1]!).version, other);
    const piece = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    const kept = await promote(chunks[2]!, newest(chunks[2]!).version, other);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const stores: Array<[{ id: string }, string]> = [[cut, textOf(chunks[1]!).trim().slice(0, 1000)], [piece, "tttt hollowfinch\n- pellbrook: the second"], [kept, "- pellbrook: the second chunk's own line."]];
    { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
      try {
        for (const [copy, text] of stores) db.prepare("UPDATE memory_records SET text=? WHERE id=? AND version=1").run(text, copy.id);
        // the bring-in copy's own source, as bring-in.ts:186-197 writes it (the copied text in its payload, the copy's evidence on it)
        for (const [copy, text] of stores.slice(0, 2)) {
          const payload = JSON.stringify({ text, kind: "bring-in", speaker: "fixture-bot", outcome: "recorded", occurredAt: Date.now(), actorId: "fixture-bot" }), hash = createHash("sha256").update(payload).digest("hex");
          db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(`bring-in:fixture:${copy.id}`, other, "fixture-room", null, null, 1, hash, "bring-in", "fixture-bot", "recorded", null, "active");
          db.prepare("INSERT INTO memory_source_versions VALUES(?,?,?,?,?)").run(`bring-in:fixture:${copy.id}`, 1, hash, payload, Date.now());
          db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(copy.id, `bring-in:fixture:${copy.id}`, Buffer.byteLength(text));
        }
      } finally { db.close(); } }
    const broughtHolds = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id IN (?,?) AND (instr(payload,'hollowfinch')>0 OR instr(payload,'tttttttttt')>0)").get(`bring-in:fixture:${cut.id}`, `bring-in:fixture:${piece.id}`) as { n: number }).n));
    expect(broughtHolds()).toBe(2);
    const rows = () => peek(db => Object.fromEntries((db.prepare("SELECT id,state,text FROM memory_records WHERE id IN (?,?,?) AND version=1").all(cut.id, piece.id, kept.id) as Array<{ id: string; state: string; text: string }>)
      .map(row => [row.id === cut.id ? "cut" : row.id === piece.id ? "piece" : "kept", `${row.state}:${row.text.length}`])));
    expect(rows()).toEqual({ cut: "active:1000", piece: `active:${stores[1]![1].length}`, kept: `active:${stores[2]![1].length}` });
    oldLineForget(scope, source!, chunks, line);
    await fixture.restart();
    await secret();
    // WITNESS (bring-in.ts:166 cut and excerpt of a line-ended chunk): both are ended at the start, the copy of the kept line stays
    expect(rows(), "a bring-in cut of a chunk that is all forgotten line, or an excerpt over the line's end, kept its words after the start").toEqual({ cut: "deleted:0", piece: "deleted:0", kept: `active:${stores[2]![1].length}` });
    expect(broughtHolds(), "a bring-in copy's own source still holds the forgotten words after the start").toBe(0);
  }, 300_000);

  // W10 SECOND FORGET (FORGET-DESIGN-1222 A6 / W10, B7; ASTRA r5 High 2): a Copy to copy of a chunk holding a whole forgotten line and the start
  // of a second line that crosses the chunk edge. The first v1.0.25 line Forget takes the whole line out of the copy, which keeps its other lines
  // in a line successor; the second takes the other line, of which the successor holds only a fragment (no key of its own): the next start
  // still lines the successor up with the blanked cut, so the fragment leaves and the copy's own line stays
  it("FORGETHEADINGS-C W10 SECOND FORGET: a copy's line successor loses a fragment of a line forgotten after it, its own line stays", async () => {
    const first = "Ravelstoke 3 cindermoor";
    const line = "Gullsward 8 penhallow ssssssssss oriskany " + "t".repeat(50);
    const head = `- alderhusk: the first chunk's own line.\n${first}\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const [source] = sourcesOf(await seedCopies("secondfg", 1, () => `${head}${pad}\n${line}\n- wrenholt: the second chunk's own line.\n`));
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`, `${source}:chunk:1`];
    const textOf = (id: string) => peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { text?: string } | undefined)?.text ?? ""));
    // precondition: chunk 0 holds the whole first line and only the start of the second
    expect({ a: textOf(chunks[0]!).includes("cindermoor") && textOf(chunks[0]!).includes("penhallow") && !textOf(chunks[0]!).includes("oriskany") }).toEqual({ a: true });
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
    const other = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(scope) as { id: string }).id));
    const copy = (await api("POST", "/api/memory/action", { action: "promote", id: chunks[0]!, version: newest(chunks[0]!).version, scopeId: other })).record as { id: string; version: number };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const copied = textOf(copy.id);
    oldLineForget(scope, source!, chunks, first, null);
    await fixture.restart();
    await secret();
    // WITNESS (A6 / B7: the first successor survives before the second Forget): the copy lost the first line only
    expect({ ...newest(copy.id), text: textOf(copy.id) }, "the first Forget ended the copy's other lines").toMatchObject({ version: 2, state: "active", text: copied.split("\n").filter(l => !l.includes("cindermoor")).join("\n") });
    oldLineForget(scope, source!, chunks, line, null);
    await fixture.restart();
    await secret();
    // WITNESS (A6, privacy): the successor's fragment of the second line is gone, its own lines stay
    expect({ fragment: textOf(copy.id).includes("penhallow"), own: textOf(copy.id).includes("alderhusk"), state: newest(copy.id).state }, "a copy's line successor kept a fragment of a line forgotten after it").toEqual({ fragment: false, own: true, state: "active" });
    expect(await recalled("penhallow"), "the fragment is still recalled").toBe(0);
  }, 300_000);

  // W10R RESTORE (FORGET-DESIGN-1222 A6 / W10 restore arm, ASTRA r5 pass 2 High 2): the backup is written before the first line Forget, so the
  // restore puts the whole copy back and cuts it again: the merged ledger keeps the first cut's 'forgotten-copy' tombstone (its old created_at,
  // restore.ts insertMemoryLedger) while the successor the restore writes gets a new one. The successor is still a machine copy, so the second
  // Forget after the restore still lines it up with the blanked cut: the fragment leaves and the copy's own line stays
  it("FORGETHEADINGS-C W10R SECOND FORGET AFTER RESTORE: a restored copy's line successor loses a fragment of a line forgotten after the restore", async () => {
    const { writeInstallationArchive } = await import("../installation-archive.ts");
    const { restoreInstallation } = await import("../installation-restore.ts");
    const { activateInstallation, reviewInstallation } = await import("../installation-activation.ts");
    const first = "Harrowgate 5 emberlock";
    const line = "Mossbright 6 quillhaven ssssssssss sandreth " + "t".repeat(50);
    const head = `- birchmantle: the first chunk's own line.\n${first}\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    const [source] = sourcesOf(await seedCopies("secondrs", 1, () => `${head}${pad}\n${line}\n- dunwhistle: the second chunk's own line.\n`));
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`, `${source}:chunk:1`];
    const textOf = (id: string) => peek(db => String((db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { text?: string } | undefined)?.text ?? ""));
    // precondition: chunk 0 holds the whole first line and only the start of the second
    expect({ a: textOf(chunks[0]!).includes("emberlock") && textOf(chunks[0]!).includes("quillhaven") && !textOf(chunks[0]!).includes("sandreth") }).toEqual({ a: true });
    const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
    const other = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(scope) as { id: string }).id));
    const copy = (await api("POST", "/api/memory/action", { action: "promote", id: chunks[0]!, version: newest(chunks[0]!).version, scopeId: other })).record as { id: string; version: number };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const copied = textOf(copy.id);
    const root = mkdtempSync(`${fixture.info.dataDir}-secondrs-`);
    try {
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      oldLineForget(scope, source!, chunks, first, null);
      await fixture.restart();
      await secret();
      await fixture.stop();
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      expect(activateInstallation(fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart();
      await secret();
      // precondition (A6 / B7 at the restore): the restore cut the restored copy again, its successor lost the first line only
      expect({ ...newest(copy.id), text: textOf(copy.id) }, "the restore ended the copy's other lines").toMatchObject({ version: 2, state: "active", text: copied.split("\n").filter(l => !l.includes("emberlock")).join("\n") });
      oldLineForget(scope, source!, chunks, line, null);
      await fixture.restart();
      await secret();
      // WITNESS (A6 after a restore, privacy): the restored successor's fragment of the second line is gone, its own lines stay
      expect({ fragment: textOf(copy.id).includes("quillhaven"), own: textOf(copy.id).includes("birchmantle"), state: newest(copy.id).state }, "a restored copy's line successor kept a fragment of a line forgotten after the restore").toEqual({ fragment: false, own: true, state: "active" });
      expect(await recalled("quillhaven"), "the fragment is still recalled").toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 300_000);
});

// W15e BRING-IN ROUTE (ASTRA :20653 item 2 / FABLE :20742, M05): the real bring-in route (a held project turn's POST
// /api/internal/project/bring-in, project-memory-tools.ts:471 -> bring-in.ts:91) asked to bring in the chunk that is all forgotten line, by
// record id, before any Forget. Every source of an imported notebook chunk is written with speaker 'import' (legacy-notebook-import.ts:260),
// and a bot's bring-in needs every source of the record's chain learnable (bring-in.ts:134, learnable.ts:20, since 52d942fdee / v1.0.20), so
// the route refuses it and writes nothing: the bring-in.ts:166 cut of a notebook chunk is not made on this build. Such a cut exists only in a
// store a build before v1.0.20 wrote; W15d is the witness for that store (RED on base). Own server (the turn dump instrumentation).
// W15g: the bring-in a build before v1.0.20 made (no learnable rule, 52d942fdee): bringInToProject itself, in the server process, in the
// mode without a bot (botInitiated absent skips only bring-in.ts:117 and :134), asked through a request file like LEGACY_IMPORT_SEED_HOOK.
const OLD_BRING_IN = { req: "old-bring-in.req", res: "old-bring-in.res" };
const OLD_BRING_IN_HOOK = `
{
  const fs=await import('node:fs'),path=await import('node:path');
  const dir=process.env.MURAGE_DATA_DIR,req=path.join(dir,${JSON.stringify(OLD_BRING_IN.req)}),res=path.join(dir,${JSON.stringify(OLD_BRING_IN.res)});
  setInterval(async()=>{
    if(!fs.existsSync(req))return;
    const ask=JSON.parse(fs.readFileSync(req,'utf8'));fs.rmSync(req,{force:true});
    let answer;
    try{
      const {database}=await import(${JSON.stringify(new URL("../database.ts", import.meta.url).href)});
      const {memoryCaptureRoster}=await import(${JSON.stringify(new URL("./capture-scope.ts", import.meta.url).href)});
      const {bringInToProject}=await import(${JSON.stringify(new URL("./bring-in.ts", import.meta.url).href)});
      answer=bringInToProject(database(),{groupId:ask.groupId,roomThreadId:ask.roomThreadId,botId:ask.botId,roster:memoryCaptureRoster(),now:Date.now(),recordId:ask.recordId});
    }catch(error){answer={ok:false,error:String(error?.message??error)};}
    fs.writeFileSync(res+'.tmp',JSON.stringify(answer));fs.renameSync(res+'.tmp',res);
  },50).unref();
}
`;
const oldBringIn = async (ask: { groupId: string; roomThreadId: string; botId: string; recordId: string }) => {
  const res = join(fixture.info.dataDir, OLD_BRING_IN.res);
  writeFileSync(join(fixture.info.dataDir, `${OLD_BRING_IN.req}.tmp`), JSON.stringify(ask));
  renameSync(join(fixture.info.dataDir, `${OLD_BRING_IN.req}.tmp`), join(fixture.info.dataDir, OLD_BRING_IN.req));
  await expect.poll(() => existsSync(res), { timeout: 30_000 }).toBe(true);
  const answer = JSON.parse(readFileSync(res, "utf8")) as { ok: boolean; recordId?: string; error?: string };
  rmSync(res, { force: true });
  return answer;
};
posixOnly("q1026-forgetheadings W15e: the real bring-in route never cuts a notebook chunk", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n${LEGACY_IMPORT_SEED_HOOK}\n${OLD_BRING_IN_HOOK}` });
    await secret();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("FORGETHEADINGS-C W15e BRING-IN ROUTE: a held project turn's bring-in of a chunk that is all forgotten line is refused and writes nothing", async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const create = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      return bot;
    };
    const lead = await create("Fixture Lead"), member = await create("Fixture Member");
    // the lead's own notebook, imported as a 1.0.25 store holds it (the W15d shape: chunk 1 is all forgotten line, longer than 1000 chars)
    const line = `Thornwhistle 8 ashenmoor ${"t".repeat(2200)} gildercombe`;
    const head = `- quenvale: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    mkdirSync(join(fixture.info.dataDir, "workspaces", lead.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", lead.id, "MEMORY.md"), `${head}${pad}\n${line}\n- rookhallow: the second chunk's own line.\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot" as const, botId: lead.id }], { bots: [{ id: lead.id }] })).length).toBeGreaterThanOrEqual(1);
    const [source] = sourcesOf([lead.id]);
    const chunk = `${source}:chunk:1`;
    // precondition: the lead's chunk 1 is active, all forgotten line, longer than the 1000-char cut, in the lead's own bot scope
    expect(peek(db => { const row = db.prepare("SELECT r.state,r.text,s.kind,s.owner_key FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE r.id=? ORDER BY r.version DESC LIMIT 1").get(chunk) as { state: string; text: string; kind: string; owner_key: string };
      return { state: row.state, all: /^t+$/.test(row.text) && row.text.length > 1000, scope: `${row.kind}:${row.owner_key}` }; })).toEqual({ state: "active", all: true, scope: `bot:${lead.id}` });
    const project = (await api("POST", "/api/groups", { name: "Fixture bring-in project", memberIds: [lead.id, member.id], setup: { bulletin: "Plain words.", defaultResponder: { kind: "member", botId: lead.id } }, channelProject: { goal: "Ship" } })).group as { id: string; threadId: string };
    const dumped = async (tag: string) => { let dump: any;
      await expect.poll(() => { try { dump = existsSync(fixture.fixtureDumpPath) ? JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) : null; } catch { dump = null; } return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 30_000 }).toBe(true);
      return dump; };
    await api("POST", `/api/groups/${project.id}/messages`, { text: "First message for the bring-in route (fixture tag w15e-first)." });
    await dumped("w15e-first");
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const broughtRows = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_sources WHERE id>=? AND id<?").get(`bring-in:${project.id}:`, `bring-in:${project.id};`) as { n: number }).n));
    const roomHolds = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id WHERE s.kind='room' AND instr(r.text,'tttttttttt')>0").get() as { n: number }).n));
    expect({ brought: broughtRows(), room: roomHolds() }).toEqual({ brought: 0, room: 0 });
    // the class (P1): every other record that carries a notebook chunk's words into the lead's reach rests on the same import sources: a
    // Copy to copy of chunk 1 brought back into the lead's own scope (two machine copies, settings.ts promote) and the owner's correction
    // of chunk 2 (authority.ts correctMemory, version 2, over 1000 chars). Made before the held turn (an owner memory write ends a held turn)
    const leadScope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunk) as { s: string }).s));
    const away = peek(db => String((db.prepare("SELECT id FROM memory_scopes WHERE id<>? AND kind<>'conversation' LIMIT 1").get(leadScope) as { id: string }).id));
    const out = (await api("POST", "/api/memory/action", { action: "promote", id: chunk, version: newest(chunk).version, scopeId: away })).record as { id: string; version: number };
    const back = (await api("POST", "/api/memory/action", { action: "promote", id: out.id, version: out.version, scopeId: leadScope })).record as { id: string; version: number };
    const corrected = `${source}:chunk:2`;
    await api("POST", "/api/memory/action", { action: "correct", id: corrected, version: newest(corrected).version, text: `${"t".repeat(1500)} the owner's own words.` });
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect({ back: peek(db => /^t+$/.test(String((db.prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(back.id, back.version) as { text: string }).text))), chunk: newest(chunk).version, corrected: newest(corrected) })
      .toEqual({ back: true, chunk: 1, corrected: { version: 2, state: "active", pin: 0 } });
    // one held turn of the lead per shape (project-memory-api.test.ts pattern): a refused bring-in ends its turn with the ledger refusal line
    const find = (value: any): Record<string, string> | undefined => {
      if (!value || typeof value !== "object") return undefined;
      if (typeof value.env?.MURAGE_COMMS_TOKEN === "string" || typeof value.env?.MURAGE_CRED_FILE === "string" && value.env?.MURAGE_PROJECT_ROLE) return value.env;
      for (const child of Object.values(value)) { const found = find(child); if (found) return found; }
      return undefined;
    };
    const shapes: Record<string, { status: number; body: any } | undefined> = {}, controls: number[] = [];
    // a turn whose context the owner's writes above revoke while it starts answers 409 to every tool (ledger refusal): a fresh held turn,
    // at most 4 per shape, until the control reaches this turn's tools; the witness call is made only on a live turn
    for (const [shape, recordId] of [["chunk", chunk], ["copy", back.id], ["corrected", corrected]] as const) for (let attempt = 0; attempt < 4 && !shapes[shape]; attempt++) {
      await api("POST", `/api/groups/${project.id}/messages`, { text: `Hold this turn (fixture tag w15e-hold-${shape}-${attempt})\n__fixture_hold_authority__` });
      const dump = await dumped(`w15e-hold-${shape}-${attempt}`);
      try {
        const env = find(withTurnSecrets(dump).mcpConfig);
        expect(env?.MURAGE_PROJECT_ROLE).toBe("lead");
        const call = async (name: string, body: unknown) => {
          const response = await fetch(new URL(`/api/internal/project/${name}`, env!.MURAGE_HARNESS_URL), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", env!)}` }, body: JSON.stringify(body) });
          const text = await response.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* the answer as text */ }
          return { status: response.status, body: parsed };
        };
        // control (not the witness): the same live token reaches the project tools of this turn
        const control = (await call("read-messages", { limit: 5 })).status;
        controls.push(control);
        if (control === 200) shapes[shape] = await call("bring-in", { recordId });
      } finally {
        writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
        await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      }
    }
    expect({ live: controls.filter(status => status === 200).length, shapes: Object.keys(shapes) }, JSON.stringify(controls)).toEqual({ live: 3, shapes: ["chunk", "copy", "corrected"] });
    // WITNESS (bring-in.ts:134 on the real route): the bring-in of the chunk that is all forgotten line, of a Copy to copy of it and of the
    // owner's correction of a chunk of the same notebook are each refused as not learnable (the class: no record resting on a notebook chunk is cut by this route)
    const refused = { status: 403, error: "This source is not eligible for learning. Ask the owner to review it." };
    expect(Object.fromEntries(Object.entries(shapes).map(([shape, reply]) => [shape, { status: reply?.status, error: reply?.body?.error }])), "the real bring-in route cut a record resting on a notebook chunk into a project")
      .toEqual({ chunk: refused, copy: refused, corrected: refused });
    // WITNESS: and nothing of it was written: no bring-in source for the project, no project record holding the line's words
    expect({ brought: broughtRows(), room: roomHolds() }, "a refused bring-in still wrote a copy of the notebook chunk").toEqual({ brought: 0, room: 0 });
  }, 300_000);

  // W15g OLD BRING-IN (ASTRA 7c0c8ccfd3 pre-check: a committed witness of the bring-in.ts:166 cut itself): the cut is made by bring-in.ts
  // (bringInToProject without a bot, as the route ran before v1.0.20) from the lead's chunk that is all forgotten line, into a real project;
  // then (LIVE) the owner's Forget of the line through the route, or (START) the v1.0.25 line Forget an older build stored and the next start
  // (D11). Either way the cut and its bring-in source lose the words; a bring-in of the kept line's chunk (chunk 0) stays.
  const W15G = [
    { how: "LIVE" as const, words: ["Brindlecote", "fenmarrow", "lyrewood", "osterhay"] },
    { how: "START" as const, words: ["Cindervale", "goldthorne", "mossgarth", "pellucid"] },
  ];
  it.each(W15G)("FORGETHEADINGS-C W15g OLD BRING-IN $how: a bring-in.ts cut of a chunk that is all forgotten line leaves with the line, a kept chunk's copy stays", async ({ how, words }) => {
    const [first, last, keptWord, tailWord] = words as [string, string, string, string];
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const lead = (await api("POST", "/api/bots", { name: `Fixture ${first}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
    const line = `${first} 9 ${last} ${"t".repeat(2200)} ${tailWord}`;
    const head = `- ${keptWord}: the first chunk's own line.\n${"- filler line for the first chunk, water the fern.\n".repeat(30)}`;
    const pad = "x".repeat(2048 - Buffer.byteLength(head) - 30);
    mkdirSync(join(fixture.info.dataDir, "workspaces", lead.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", lead.id, "MEMORY.md"), `${head}${pad}\n${line}\n- rookhallow ${tailWord}: the second chunk's own line.\n`);
    expect((await seedLegacyImport(fixture.info.dataDir, [{ kind: "bot" as const, botId: lead.id }], { bots: [{ id: lead.id }] })).length).toBeGreaterThanOrEqual(1);
    const [source] = sourcesOf([lead.id]);
    const chunks = [`${source}:chunk:0`, `${source}:chunk:1`, `${source}:chunk:2`];
    const project = (await api("POST", "/api/groups", { name: `Fixture ${first} project`, memberIds: [lead.id], setup: { bulletin: "Plain words.", defaultResponder: { kind: "member", botId: lead.id } }, channelProject: { goal: "Ship" } })).group as { id: string; threadId: string };
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // the copies bring-in.ts makes: chunk 1 (all forgotten line, over 1000 chars: the :166 cut) and chunk 0 (the kept line, the control)
    const cut = await oldBringIn({ groupId: project.id, roomThreadId: project.threadId, botId: lead.id, recordId: chunks[1]! });
    const kept = await oldBringIn({ groupId: project.id, roomThreadId: project.threadId, botId: lead.id, recordId: chunks[0]! });
    expect({ cut: cut.ok, kept: kept.ok }, JSON.stringify([cut, kept])).toEqual({ cut: true, kept: true });
    const copyRow = (id: string) => peek(db => { const r = db.prepare("SELECT state,text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { state: string; text: string }; return `${r.state}:${r.text.length}:${/^t*$/.test(r.text)}`; });
    const broughtHolds = () => peek(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>=? AND source_id<? AND instr(payload,'tttttttttt')>0").get(`bring-in:${project.id}:`, `bring-in:${project.id};`) as { n: number }).n));
    // precondition: the cut is what bring-in.ts:166 stores (1000 chars, all line, no kept byte) and its bring-in source holds the words
    expect({ cut: copyRow(cut.recordId!), source: broughtHolds(), kept: copyRow(kept.recordId!).startsWith("active:") }).toEqual({ cut: "active:1000:true", source: 1, kept: true });
    if (how === "LIVE") {
      // the owner's Forget of the line through the route (a saved memory holding it, POST /api/memory/action forget), as the W1-W3 rows
      const target = await remember(`fixture-${first}`, line);
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
      await forget("record", target.id);
    } else {
      const scope = peek(db => String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id=? LIMIT 1").get(chunks[0]) as { s: string }).s));
      storeKeysW15g(scope, [line]);
      blankOldLine(source!, chunks, line);
      await fixture.restart();
      await secret();
    }
    // WITNESS: the bring-in.ts:166 cut of the chunk that is all forgotten line no longer holds the words, nor does its bring-in source
    expect(copyRow(cut.recordId!), "a bring-in.ts cut of a chunk that is all forgotten line kept its words").toBe("deleted:0:true");
    expect(broughtHolds(), "the cut's bring-in source still holds the forgotten words").toBe(0);
    // WITNESS (no over-deletion): the project copy of the kept line's chunk stays, and is still recalled
    expect({ kept: copyRow(kept.recordId!).startsWith("active:"), recalled: await recalled(keptWord) >= 1 }, "the copy of a chunk without the forgotten line left with it").toEqual({ kept: true, recalled: true });
  }, 300_000);

  /** The older build's stored line key and blanked notebook revision, each chunk version overlapping the line ended (v1.0.25 forget.ts; the same
   * state oldLineForget writes for W15c/W15d, a precondition, never the witness). */
  const storeKeysW15g = (scope: string, lines: string[]) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
    try {
      const put = db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'owner-forget',?)");
      for (const line of lines) put.run(randomUUID(), scope, `line:${createHash("sha256").update(line).digest("hex")}`, Date.now());
    } finally { db.close(); }
  };
  const blankOldLine = (source: string, chunks: string[], line: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
    try {
      db.exec("BEGIN IMMEDIATE");
      const row = db.prepare("SELECT revision,payload FROM memory_source_versions WHERE source_id=? ORDER BY revision DESC LIMIT 1").get(source) as { revision: number; payload: string };
      const stored = JSON.parse(row.payload) as { text: string }; let at = 0; const ranges: Array<[number, number]> = [];
      stored.text = stored.text.split("\n").map(l => { const from = at; at += Buffer.byteLength(l) + 1; if (l.trim() !== line) return l; ranges.push([from, from + Buffer.byteLength(l)]); return " ".repeat(Buffer.byteLength(l)); }).join("\n");
      db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(JSON.stringify(stored), source, row.revision);
      for (const chunk of db.prepare("SELECT r.id,r.version,e.start_byte AS b,e.end_byte AS e FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.id IN (?,?,?) AND r.text!='' AND e.source_id=? AND e.source_revision=?").all(chunks[0], chunks[1], chunks[2], source, row.revision) as Array<{ id: string; version: number; b: number; e: number }>) {
        if (!ranges.some(([from, to]) => from < chunk.e && chunk.b < to)) continue;
        db.prepare("INSERT OR IGNORE INTO memory_tombstones VALUES(?,'record',?,?,NULL,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'forgotten-copy',?)").run(randomUUID(), chunk.id, chunk.version, Date.now());
        db.prepare("UPDATE memory_records SET text='',state='deleted',owner_pinned=0 WHERE id=? AND version=?").run(chunk.id, chunk.version);
      }
      db.exec("COMMIT");
    } finally { db.close(); }
  };
});

// W6(a) KILL INSIDE (DESIGN-FORGETHEADINGS-1026 W6(a), ASTRA :20831 item 2, restore.ts:225-242): the owner's Forget (POST
// /api/memory/action, forget.ts:91 one BEGIN IMMEDIATE .. COMMIT) is held after forgetNotebookLines ended V and before it inserts S, and
// the server is SIGKILLed by pid there. The hold is a trigger seeded in the fixture store (BEFORE INSERT ON memory_records of a notebook
// chunk id that already has a deleted, empty version: only S), running a long cross-join count; the route and the Forget code are unchanged.
// A Forget that answers means the hold was not reached and the row fails (design: no PARTIAL pass). After the restart the store holds
// nothing of the Forget (V live with its words, no line key, no S, the owner's saved line live); a second Forget then passes W1.
// mSPLIT-TX (a commit between end V and insert S) leaves V ended with no S: RED at the nothing-of-the-Forget assertion. Own server.
posixOnly("q1026-forgetheadings W6(a): a server killed inside the Forget keeps nothing of it", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    await secret();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("FORGETHEADINGS-C W6(a) KILL INSIDE: a server killed between the end of V and the insert of S holds nothing of the Forget, a second Forget passes W1", async () => {
    const row: Row = { name: "W6a", n: 3, heading: "# Wyndcrest", forgotten: "Wyndcrest", word: "wyndcrest", neighbours: ["quillhaven", "rushbarrow"] };
    const chunks = sourcesOf(await seedCopies(row.neighbours[0], row.n, () => notebook(row))).map(source => `${source}:chunk:0`);
    const target = await remember(`fixture-${row.neighbours[0]}`, row.forgotten);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    expect(chunks.length).toBe(row.n);
    /** What the Forget would change: the chunk versions (state, words kept), the stored import line keys, the owner's saved line. */
    const store = () => peek(db => ({
      chunks: chunks.map(id => (db.prepare("SELECT version,state,instr(lower(text),?)>0 AS words FROM memory_records WHERE id=? ORDER BY version").all(row.word, id) as Array<{ version: number; state: string; words: number }>).map(v => `${v.version}:${v.state}:${v.words ? "words" : "-"}`).join(",")),
      keys: Number((db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='import'").get() as { n: number }).n),
      saved: String((db.prepare("SELECT state FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(target.id) as { state: string }).state),
    }));
    const before = store();
    expect(before.chunks).toEqual(chunks.map(() => "1:active:words"));
    expect(await recalled(row.word)).toBeGreaterThanOrEqual(row.n);
    // the hold: S is the only insert of a notebook chunk id with a deleted, empty version (the importer writes version 1 of a new id)
    const seed = (sql: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 }); try { db.exec(sql); } finally { db.close(); } };
    seed(`CREATE TABLE fx_hold(n INTEGER); WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<4000) INSERT INTO fx_hold SELECT n FROM c;
      CREATE TRIGGER fx_hold_s BEFORE INSERT ON memory_records WHEN NEW.id>='legacy:' AND NEW.id<'legacy;' AND EXISTS(SELECT 1 FROM memory_records m WHERE m.id=NEW.id AND m.state='deleted' AND m.text='')
      BEGIN SELECT count(*) FROM fx_hold a, fx_hold b, fx_hold c; END;`);
    const pid = fixture.child.pid!;
    /** Whether a second connection can take the write lock now (BEGIN IMMEDIATE within waitMs), i.e. no write transaction is open. */
    const writable = (waitMs: number) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: waitMs }); try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); return true; } catch (error) { if (/locked|busy/i.test(String((error as Error).message))) return false; throw error; } finally { db.close(); } };
    expect(writable(15_000), "setup: a write transaction was already open before the Forget").toBe(true);
    let answered = false;
    const pending = fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "forget", kind: "record", id: target.id }) })
      .then(response => { answered = true; return response.status; }, () => -1);
    // the Forget is unanswered for 2 s (held inside its transaction at S), then the server is killed by its pid
    await new Promise(resolve => setTimeout(resolve, 2_000));
    // the kill lands inside the Forget's write transaction: it still holds the write lock (3 s busy wait on a second connection), unanswered
    expect(writable(3_000), "the Forget's write transaction was not open at the kill (the hold at S was not reached)").toBe(false);
    expect(answered, "the Forget answered: the hold between the end of V and the insert of S was not reached").toBe(false);
    process.kill(pid, "SIGKILL");
    await expect.poll(() => fixture.child.exitCode !== null || fixture.child.signalCode !== null, { timeout: 30_000 }).toBe(true);
    expect(await pending).toBe(-1);
    seed("DROP TRIGGER fx_hold_s; DROP TABLE fx_hold;");
    await fixture.restart();
    await secret();
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    // WITNESS (D5 kill safety (a)): the store holds nothing of the Forget: V live with its words, no line key, no S, the saved line live
    expect(store(), "a server killed inside the Forget kept part of it (V ended without S, or a line key)").toEqual(before);
    // and the owner still recalls the line from every copy (nothing of it was applied at the start either)
    expect(await recalled(row.word), "the line left at the start after a killed Forget").toBeGreaterThanOrEqual(row.n);
    // a second Forget passes W1: the words leave every copy, the neighbours stay, each chunk is V deleted then S active
    await forget("record", target.id);
    expect(await recalled(row.word), "forgotten line still recalled after the second Forget").toBe(0);
    expect({ a: await recalled(row.neighbours[0]), b: await recalled(row.neighbours[1]) }, "a neighbour line left with the forgotten line").toEqual({ a: row.n, b: row.n });
    for (const chunk of chunkVersions(row.neighbours[0])) expect(chunk, "chunk not replaced by V+1 after the second Forget").toEqual(["deleted:forgotten-copy", "active:none"]);
  }, 300_000);
});

// W8 INFLIGHT (DESIGN-FORGETHEADINGS-1026 W8 / D2 (d), ASTRA :20831 item 2, restore.ts:229-242): the memory helper (the forked
// memory/worker child of the server the test started) is held with SIGSTOP, V's index receipt is made pending by the owner's real route
// (archive, then restore-archive: retention.ts:86), so the controller's index batch (worker-controller.ts:1360) goes out holding V's words;
// the owner forgets the line (POST /api/memory/action), then SIGCONT and the drain. Read from memory-index.db itself, read-only, no recall
// filter: no lexical row holds the word, no entries or vectors row for (id, V), the entries row for (id, S) holds a neighbour. The answer the
// helper sends for the held batch marks a receipt indexed only if it is not delete-pending (worker-controller.ts:2371): V ended (the fix)
// is removed; mINPLACE (V blanked in place, same version, receipt pending) is marked indexed with the old words: RED at the lexical row,
// which is also the proof that the batch was out when the Forget ran. Own server.
/** Live memory helper processes under the started server (any depth), by pid (memrows-fresh-save-1024-api.test.ts pattern). */
const helpers = (): number[] => {
  const parent = new Map<number, number>(), worker: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      parent.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").some(part => /memory[\\/]worker/.test(part))) worker.push(Number(name));
    } catch { /* the process ended while it was read */ }
  }
  const under = (pid: number) => { for (let at = pid, hops = 0; at > 1 && hops < 64; at = parent.get(at) ?? 0, hops++) if (at === fixture.child.pid) return true; return false; };
  return worker.filter(under).sort((a, b) => a - b);
};
posixOnly("q1026-forgetheadings W8: a Forget while an index batch holding the chunk is out leaves no word in the index", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEGACY_IMPORT_SEED_HOOK });
    await secret();
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("FORGETHEADINGS-C W8 INFLIGHT: a Forget while the helper holds a batch with the chunk's words leaves no word, no (id, V) row and S indexed", async () => {
    const row: Row = { name: "W8", n: 1, heading: "# Thistlewick", forgotten: "Thistlewick", word: "thistlewick", neighbours: ["orrisdale", "pennyvoss"] };
    const [chunk] = sourcesOf(await seedCopies(row.neighbours[0], row.n, () => notebook(row))).map(source => `${source}:chunk:0`) as [string];
    const target = await remember(`fixture-${row.neighbours[0]}`, row.forgotten);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const receipt = (version: number) => peek(db => String((db.prepare("SELECT lexical_status AS s FROM memory_projection_receipts WHERE record_id=? AND record_version=?").get(chunk, version) as { s?: string } | undefined)?.s ?? "none"));
    const v = newest(chunk).version;
    // a search starts the helper; V is indexed, archived (the helper takes it out), and the helper settles
    expect(await recalled(row.word)).toBeGreaterThanOrEqual(1);
    await expect.poll(() => receipt(v), { timeout: 60_000 }).toBe("indexed");
    await api("POST", "/api/memory/action", { action: "archive", id: chunk, version: v });
    await expect.poll(() => receipt(v).startsWith("pending"), { timeout: 60_000 }).toBe(false);
    await expect.poll(() => helpers().length, { timeout: 60_000 }).toBe(1);
    const held = helpers();
    await expect.poll(async () => (await api("GET", "/api/memory/status")).runtime?.indexing, { timeout: 30_000 }).toBe(false);
    let answered = 0;
    try {
      for (const pid of held) process.kill(pid, "SIGSTOP");
      // the owner restores V from the archive: its receipt is pending, and the controller's next batch goes to the held helper with V's words
      await api("POST", "/api/memory/action", { action: "restore-archive", id: chunk, version: v });
      expect(receipt(v)).toBe("pending");
      // the controller sent its next batch (V's words) to the held helper: its index batch is out (GET /api/memory/status runtime.indexing,
      // worker-controller.ts status()), and it was not out before the restore made V pending
      await expect.poll(async () => (await api("GET", "/api/memory/status")).runtime?.indexing, { timeout: 30_000 }).toBe(true);
      expect(helpers(), "setup: a second helper took the batch instead of the held one").toEqual(held);
      // the owner's Forget of the line, while the batch is out
      answered = (await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "forget", kind: "record", id: target.id }), signal: AbortSignal.timeout(60_000) })).status;
    } finally {
      for (const pid of held) { try { process.kill(pid, "SIGCONT"); } catch { /* it ended */ } }
    }
    expect(answered).toBeLessThan(300);
    const s = newest(chunk).version;
    // the drain: no receipt of V or of the newest version is pending any more
    await expect.poll(() => [receipt(v), receipt(s)].some(state => /pending/.test(state)), { timeout: 120_000 }).toBe(false);
    await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    const index = <T>(read: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(fixture.info.dataDir, "memory-index.db"), { readOnly: true, timeout: 15_000 }); try { return read(db); } finally { db.close(); } };
    // WITNESS (D2 (d), privacy): no lexical row of the index holds the forgotten word, in any scope (no recall filter)
    expect(index(db => Number((db.prepare("SELECT count(*) AS n FROM lexical WHERE lexical MATCH ?").get(`"${row.word}"`) as { n: number }).n)), "the index still holds the forgotten word: the held batch marked an in-place version indexed").toBe(0);
    // WITNESS: no entries or vectors row for (id, V)
    expect(index(db => ({ entries: Number((db.prepare("SELECT count(*) AS n FROM entries WHERE id=? AND version=?").get(chunk, v) as { n: number }).n), vectors: Number((db.prepare("SELECT count(*) AS n FROM vectors WHERE id=? AND version=?").get(chunk, v) as { n: number }).n) })), "the index still holds the ended version V").toEqual({ entries: 0, vectors: 0 });
    // WITNESS (no over-deletion): the entries row for (id, S) holds the chunk's neighbour line
    expect(index(db => (db.prepare("SELECT text FROM entries WHERE id=? AND version=?").all(chunk, s) as Array<{ text: string }>).map(r => r.text.includes(row.neighbours[1]))), "the successor S is not indexed with the chunk's kept lines").toEqual([true]);
  }, 300_000);
});
