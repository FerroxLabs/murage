// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-forgetnote (owner: q1026-forgetnote; MAIN-RULING WITHDRAWN :32584 of :17234 (1) on the notebook sweep, Sean's sentence :16940):
// "Forget removes this memory. Your bots stop using it at once and it leaves their notebooks." With the new memory store off (the default),
// the Memory screen's Forget (POST /api/memory/action on the real booted server, the body MemoryReview.tsx:138 sends) takes the forgotten
// words' lines out of every bot's notebook files in one pass, by line key (line-keys.ts), and the bot's next prompt no longer carries them.
// FN1 two bots holding the line (MEMORY.md and memory/<topic>.md, other list marks and spacing) lose it, a bot with a similar line keeps
//     every byte, no other file is left beside the notebooks, and the next owner prompt (standingContextParts) has no line.
// FN2 a notebook that cannot be written: the press is not said done (no 200, the screen's "That did not work. Try again."); pressing again
//     once it can be written finishes it.
// FN3 a Forget committed before a crash cut its pass short: the owner's next press finishes it.
// FN5 (MAIN-RULING :17060 (2)) on a real small filesystem (it-remote IT_DOCKER_EXTRA "--tmpfs /strict:size=256m"): below the server's write
//     floor the press is refused before anything is written (existing 507 disk refusal); with room again, the press finishes.
// FN4 time of one Forget with 100 bots holding long notebooks (reported, not asserted).
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as atomic from "../atomic.ts";
import { forgottenForEngine } from "../forget-refs.ts";
import { DATA_DIR } from "../config.ts";
import { canonical, resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { carryRestoredMemoryDeletions, heldLineKeys, keepLineForgetRequester } from "./restore.ts";
import { restoreInstallation, rollbackInstallationRestore } from "../installation-restore.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { crashSignal } from "../testing/forget-crash.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, sleep, startServer, waitExited } from "../testing/strict-fs.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { notebookRoot, writeMemoryFile } from "../workspace.ts";
import { standingContextParts } from "../standing-context.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { forgetMemory } from "./forget.ts";
import { putKept } from "./forgotten-phrases.ts";
import { KEPT_LINE_KEY, KEPT_OWNER_LINE, notebookPasses, ownerLineDigest } from "./kept-passes.ts";
import { forgottenLineKeys } from "./line-keys.ts";
import { finishNotebookForgetsAtStart } from "./settings.ts";
import { setMemoryMode } from "./repository.ts";

const NOW = Date.now() - 3_600_000;
const LINE = "Juniper is the spare-room code.";
const FINCH = `# Memory\n\n- ${LINE}\n- The plant on my desk is a fern.\n`;
const WREN = `# Notes\n\n1.  Juniper   is the spare-room code.\nWren waters the fern on Fridays.\n`;
const WREN_TOPIC = `## House\n\n* ${LINE}\n* The boiler is in the hall.\n`;
// shares words and a phrase with the forgotten line, never the line itself: every byte stays
const ROBIN = `# Memory\n\n- ${LINE.slice(0, -1)} for guests.\n- The spare-room code is Juniper.\n- Juniper is the spare-room code\n`;
const bots = ["finch", "wren", "robin"];
const roster: MemoryRoster = { bots: bots.map(id => ({ id, threadId: `${id}-direct`, section: "Ops" })), groups: [] };
useOutsideStoreFixture();
beforeEach(async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
});
afterEach(() => { for (const id of bots) try { chmodSync(notebookRoot(id), 0o700); chmodSync(join(notebookRoot(id), "memory"), 0o700); } catch { /* not made */ } stopMemoryRevocation(); closeDatabase(); });

/** The owner's fact in finch's chat, resting on the whole captured message (as forgetsimple-1025.test.ts W1 makes it). */
function fact(id = "fixture-juniper", text = LINE) {
  const thread = "finch-direct", source = `message:${thread}:m-${id}`;
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(thread, `m-${id}`, NOW, text, JSON.stringify({ id: `m-${id}`, role: "user", kind: "text", text, at: NOW }));
  captureSource(database(), { id: source, threadId: thread, messageId: `m-${id}`, kind: "text", speaker: "owner", outcome: "recorded", text });
  const db = database(), row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(source)!;
  insertMemoryRecord(db, { id, version: 1, scopeId: String(row.scope_id), kind: "fact", text, assertion: "owner-statement", state: "active", validFrom: NOW, createdAt: NOW });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, source, Number(row.revision), 0, Buffer.byteLength(text));
}
function notebooks() {
  writeMemoryFile("finch", FINCH); writeMemoryFile("wren", WREN); writeMemoryFile("robin", ROBIN);
  writeFileSync(join(notebookRoot("wren"), "memory", "house.md"), WREN_TOPIC);
}
const read = (bot: string, ...parts: string[]) => readFileSync(join(notebookRoot(bot), ...(parts.length ? parts : ["MEMORY.md"])), "utf8");
/** Every file under a bot's notebook folder, relative (a temp or backup copy the pass left would show here). */
const files = (dir: string, at = ""): string[] => readdirSync(join(dir, at), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(dir, join(at, entry.name)) : [join(at, entry.name)]).sort();
/** The memory block of the bot's next owner prompt, read the way a dispatch reads it. */
const prompt = (id: string) => { closeDatabase(); setMemoryMode("active"); return standingContextParts({ id, section: "Ops" }, { ownerAudience: true, fileTools: true }).memory; };
type Answer = { status: number; body: Record<string, unknown> };
type Action = (body: Record<string, unknown>, path?: string, method?: "POST" | "PATCH") => Promise<Answer>;
/** Boots the real server on this home and hands `use` a caller of POST /api/memory/action with the desktop's headers; stopped before return. */
async function onServer<T>(use: (action: Action) => Promise<T>, roster_ = roster, options: { env?: Record<string, string>; config?: object; existing?: boolean; interrupted?: boolean } = {}): Promise<T> {
  closeDatabase(); await stopWalMaintenance();
  if (!options.existing) {
    writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify(options.config ?? { instances: {} }));
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster_.bots.map(bot => ({ ...bot, name: `Fixture ${bot.id}`, tasks: [] }))));
    writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  }
  const port = await freePortBlock([0, 1], 19_961, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, ...options.env });
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    const result = await use(async (body, path = "/api/memory/action", method = "POST") => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    });
    if (options.interrupted) {
      expect(await waitExited(run)).toBe(true);
      expect(run.out()).toContain("FORGETSTART-STOPPED notebook");
      expect(crashSignal(run.child.signalCode, run.child.exitCode, run.out())).toBe("SIGKILL");
    }
    return result;
  } finally {
    if (run.exited() === undefined) run.child.kill("SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }
}
const recordText = () => { const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }); try { return db.prepare("SELECT group_concat(text,'') AS t FROM memory_records WHERE id='fixture-juniper'").get()!.t; } finally { db.close(); } };
// the press the Memory screen sends (MemoryReview.tsx:138, project-memory-ui.ts:73): the record and the version on screen
const PRESS = { action: "forget", kind: "record", id: "fixture-juniper", revision: 1 };

it("FN1 the Memory screen's Forget takes the line out of every bot's notebook files, keeps every other byte and the next prompt drops it", { timeout: 240_000 }, async () => {
  notebooks(); fact();
  const general = { kind: "general" } as const;
  writeMemoryFile("wren", `- ${LINE}\n- The fern is on the desk.\n`, general);
  expect(prompt("finch")).toContain(LINE);
  expect(prompt("wren")).toContain("Juniper   is the spare-room code.");
  const before = Object.fromEntries(bots.map(id => [id, files(notebookRoot(id))]));
  const answer = await onServer(action => action(PRESS));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(recordText()).toBe("");
  // the behavioural assertions: the line leaves both notebooks (MEMORY.md and the topic note), and nothing else in them changes
  expect(read("finch")).toBe(`# Memory\n\n- The plant on my desk is a fern.\n`);
  expect(read("wren")).toBe(`# Notes\n\nWren waters the fern on Fridays.\n`);
  expect(read("wren", "memory", "house.md")).toBe(`## House\n\n* The boiler is in the hall.\n`);
  expect(readFileSync(join(notebookRoot("wren", general), "GENERAL.md"), "utf8")).toBe("- The fern is on the desk.\n");
  // a similar line (a word or a phrase shared, another ending) stays byte for byte
  expect(read("robin")).toBe(ROBIN);
  // no temp or backup copy of the removed words is left beside any notebook
  for (const id of bots) expect(files(notebookRoot(id)), id).toEqual(before[id]);
  // the next owner prompt of each bot no longer carries the line; robin's keeps its own
  expect(prompt("finch")).not.toContain(LINE);
  expect(prompt("wren")).not.toMatch(/Juniper\s+is the spare-room code\./);
  expect(prompt("robin")).toContain(`${LINE.slice(0, -1)} for guests.`);
});

// [write] the topic folder cannot be written; [read] (ASTRA 047eac6 High) it cannot even be listed, which once read as "no notes"
it.skipIf(process.platform === "win32").each([["write", 0o500], ["read", 0o000]] as const)("FN2 [%s] a notebook that cannot be cleaned is not said done, and pressing again once it can finishes the Forget", { timeout: 300_000 }, async (_kind, mode) => {
  notebooks(); fact();
  const { first, second } = await onServer(async action => {
    chmodSync(join(notebookRoot("wren"), "memory"), mode);
    let first: Answer;
    try { first = await action(PRESS); } finally { chmodSync(join(notebookRoot("wren"), "memory"), 0o700); }
    const held = read("wren", "memory", "house.md");
    return { first: { ...first, held }, second: await action(PRESS) };
  });
  // the behavioural assertions: the first press is refused (never 200) while the topic note still holds the line
  expect(first.held).toBe(WREN_TOPIC);
  expect(first.status, JSON.stringify(first.body)).not.toBe(200);
  // pressing again finishes it
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(read("wren", "memory", "house.md")).toBe(`## House\n\n* The boiler is in the hall.\n`);
  expect(read("finch")).toBe(`# Memory\n\n- The plant on my desk is a fern.\n`);
  expect(read("robin")).toBe(ROBIN);
});

async function interruptNotebookSweep(press: typeof PRESS) {
  const hook = join(DATA_DIR, "interrupt-notebook.mjs"), target = canonical(join(notebookRoot("wren"), "memory", "house.md"));
  writeFileSync(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(target)}) {
    fs.writeSync(1, "FORGETSTART-STOPPED notebook\\n");
    process.kill(process.pid, "SIGKILL");
  }
  return rename(from, to);
};
syncBuiltinESMExports();`);
  await onServer(async action => { await expect(action(press)).rejects.toThrow(); }, roster, { interrupted: true, env: { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` } });
}

it("FN3 a Forget whose commit landed before a crash cut the notebook pass short: the owner's next press finishes it", { timeout: 240_000 }, async () => {
  notebooks(); fact();
  await interruptNotebookSweep(PRESS);
  expect(recordText()).toBe("");
  expect(read("finch")).not.toContain(LINE);
  expect(read("wren", "memory", "house.md")).toBe(WREN_TOPIC);
  const again = await onServer(action => action(PRESS));
  // the behavioural assertions: the press finished what the crash left, and said so
  expect(read("finch"), JSON.stringify(again.body)).toBe(`# Memory\n\n- The plant on my desk is a fern.\n`);
  expect(read("wren", "memory", "house.md")).toBe(`## House\n\n* The boiler is in the hall.\n`);
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(prompt("finch")).not.toContain(LINE);
});

/** Every place beside its home where a bot keeps notes: another team's, a project's and a room's (execution-audience.ts partitionRoots). */
const PLACES = [{ kind: "team", teamId: "team-a" }, { kind: "project", groupId: "project-a" }, { kind: "room", groupId: "room-a" }] as const;
it("FN14 the Memory screen's press reaches every place a bot keeps notes, and its next prompt there", { timeout: 240_000 }, async () => {
  notebooks(); fact();
  for (const place of PLACES) { writeMemoryFile("finch", FINCH, place); writeFileSync(join(notebookRoot("finch", place), "memory", "house.md"), WREN_TOPIC); writeMemoryFile("robin", ROBIN, place); }
  const at = (bot: string, place: typeof PLACES[number], ...parts: string[]) => readFileSync(join(notebookRoot(bot, place), ...(parts.length ? parts : ["MEMORY.md"])), "utf8");
  const promptAt = (place: typeof PLACES[number]) => { closeDatabase(); setMemoryMode("active"); return standingContextParts({ id: "finch", section: "Ops" }, { ownerAudience: true, fileTools: true, partition: place }).memory; };
  for (const place of PLACES) expect(promptAt(place)).toContain(LINE);
  const answer = await onServer(action => action(PRESS));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(PLACES.map(place => [place.kind, at("finch", place), at("finch", place, "memory", "house.md"), promptAt(place).includes(LINE), at("robin", place)]))
    .toEqual(PLACES.map(place => [place.kind, `# Memory\n\n- The plant on my desk is a fern.\n`, `## House\n\n* The boiler is in the hall.\n`, false, ROBIN]));
});

function stepBack(to: string) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("../../scripts/installation-recovery.ts", import.meta.url)), "memory-downgrade", "--data-dir", DATA_DIR, "--to", to], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 120_000 });
}

it.each(["16", "15"])("FN17 step back to %s, edit, then update", { timeout: 300_000 }, async to => {
  notebooks(); fact();
  await interruptNotebookSweep(PRESS);
  writeMemoryFile("finch", FINCH);
  const ran = stepBack(to);
  expect(ran.status, ran.stderr.slice(0, 800)).toBe(0);
  expect(read("wren", "memory", "house.md")).toBe("## House\n\n* The boiler is in the hall.\n");
  const finished = read("finch");
  writeFileSync(join(notebookRoot("wren"), "memory", "house.md"), WREN_TOPIC);
  await onServer(async () => {});
  expect([finished, read("finch"), read("wren", "memory", "house.md")]).toEqual([FINCH, FINCH, WREN_TOPIC]);
});

it("FN18 step back checks the topic before changing the main notebook", { timeout: 300_000 }, async () => {
  notebooks(); fact();
  await interruptNotebookSweep(PRESS);
  const file = join(notebookRoot("wren"), "memory", "house.md");
  writeMemoryFile("wren", WREN);
  renameSync(file, file + ".away");
  const refused = stepBack("16");
  expect([refused.status, refused.stderr.includes("notebook-unreachable"), read("wren")]).toEqual([1, true, WREN]);
  renameSync(file + ".away", file);
  expect(stepBack("16").status).toBe(0);
  expect(read("wren", "memory", "house.md")).not.toContain(LINE);
});

it("FN19 step back keeps a newer editor line in the same topic", { timeout: 300_000 }, async () => {
  notebooks(); fact();
  await interruptNotebookSweep(PRESS);
  const file = join(notebookRoot("wren"), "memory", "house.md");
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const pass = notebookPasses(db).find(p => p.bot === "wren")!;
    for (const digest of pass.keys) putKept(db, { bot: pass.bot, pass: "unknown:fixture:record-" + pass.epoch, kind: KEPT_LINE_KEY, digest, units: 0, seq: 1 });
    putKept(db, { bot: pass.bot, pass: "", kind: KEPT_OWNER_LINE, digest: ownerLineDigest(DATA_DIR, file, "* " + LINE), units: 0, seq: 2 });
  } finally { db.close(); }
  writeFileSync(file, WREN_TOPIC + "- " + LINE + "\n");
  expect(stepBack("15").status).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(WREN_TOPIC);
});

it.each(["", "memory"])("FN21 a Windows folder must confirm publication in %s even on retry", async part => {
  notebooks(); fact();
  const bot = "wren", db = database();
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: PRESS.id }, false, tx => keepLineForgetRequester(tx, [...forgottenLineKeys(LINE), ...heldLineKeys(LINE)], bot, true));
  const folder = canonical(join(notebookRoot(bot), part));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const flush = vi.spyOn(atomic, "flushWindowsFolder").mockImplementation(dir => dir !== folder);
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    for (let attempt = 0; attempt < 2; attempt++) {
      flush.mockClear();
      expect(() => finishNotebookForgetsAtStart(roster)).toThrow("MEMORY_NOTEBOOK_NOT_CLEANED");
      expect(flush).toHaveBeenCalledWith(folder);
      expect(read(bot)).not.toContain("Juniper");
      expect(read(bot, "memory", "house.md")).not.toContain(LINE);
    }
    flush.mockReturnValue(true);
    finishNotebookForgetsAtStart(roster);
    expect(db.prepare("SELECT name FROM transcript_index_state WHERE name GLOB 'forgotten_requester_1026:*' AND skipped=1").get()).toBeUndefined();
  } finally { Object.defineProperty(process, "platform", platform); flush.mockRestore(); }
});

it("FN15 a press cut short is finished in every place by the step back to 1.0.26, for a bot with no home folder too", { timeout: 300_000 }, async () => {
  notebooks(); fact();
  rmSync(notebookRoot("robin"), { recursive: true });
  for (const place of PLACES) writeMemoryFile("robin", FINCH, place);
  await interruptNotebookSweep(PRESS);
  const at = () => PLACES.map(place => readFileSync(join(notebookRoot("robin", place), "MEMORY.md"), "utf8"));
  expect(at(), "setup: the press was cut before this bot").toEqual(PLACES.map(() => FINCH));
  expect(existsSync(notebookRoot("robin")), "setup: no home folder").toBe(false);
  const ran = stepBack("16");
  expect({ status: ran.status, notes: at() }, ran.stderr.slice(0, 800)).toEqual({ status: 0, notes: PLACES.map(() => `# Memory\n\n- The plant on my desk is a fern.\n`) });
});

it.each([1, 10, 100])("FN4 time of one Forget with %i bots holding long notebooks", { timeout: 300_000 }, async count => {
  const many: MemoryRoster = { bots: Array.from({ length: count }, (_, i) => ({ id: i ? `bot${i}` : "finch", threadId: i ? `bot${i}-direct` : "finch-direct", section: "Ops" })), groups: [] };
  setMemoryCaptureRoster(() => many); reconcileMemoryRoster(many);
  const filler = Array.from({ length: 2000 }, (_, i) => `- Fixture note ${i}: the shelf by the window holds box ${i}.`).join("\n");
  for (const bot of many.bots) {
    writeMemoryFile(bot.id, `# Memory\n\n${filler}\n- ${LINE}\n`);
    writeFileSync(join(notebookRoot(bot.id), "memory", "long.md"), `${filler}\n`);
  }
  fact();
  const timed = await onServer(async action => { const start = performance.now(); const answer = await action(PRESS); return { answer, ms: Math.round(performance.now() - start) }; }, many);
  console.log(`FN4 one Forget, ${count} bots x (MEMORY.md + memory/long.md) of ${filler.length} bytes each: ${timed.ms} ms, status ${timed.answer.status}`);
  expect(timed.answer.status, JSON.stringify(timed.answer.body)).toBe(200);
});

const OTHER = "The bicycle is by the shed.";
const PRESS_OTHER = { ...PRESS, id: "fixture-bicycle" };
const PARAPHRASE = "The shed is where I left the bicycle.";

it("FN6 Forget A, tell A again, then Forget B keeps A and the paraphrase", { timeout: 240_000 }, async () => {
  notebooks(); fact(); fact(PRESS_OTHER.id, OTHER);
  await onServer(async action => {
    expect((await action(PRESS)).status).toBe(200);
    expect(read("finch")).not.toContain(LINE);
    writeMemoryFile("finch", `# Memory\n\n${LINE}\n${OTHER}\n${PARAPHRASE}\n`);
    expect((await action(PRESS_OTHER)).status).toBe(200);
  });
  expect(read("finch")).toBe(`# Memory\n\n${LINE}\n${PARAPHRASE}\n`);
  expect(prompt("finch")).toContain(LINE);
  expect(prompt("finch")).not.toContain(OTHER);
});

it("FN7 Forget keeps the product heading and removes an owner-written heading", { timeout: 240_000 }, async () => {
  const heading = "## Bicycle route";
  writeMemoryFile("finch", `# Memory\n\n${heading}\n${OTHER}\n`);
  writeFileSync(join(notebookRoot("finch"), "memory", "ride.md"), `# Memory\n${heading}\n${PARAPHRASE}\n`);
  fact(PRESS_OTHER.id, `# Memory\n${heading}`);
  expect((await onServer(action => action(PRESS_OTHER))).status).toBe(200);
  expect([read("finch"), read("finch", "memory", "ride.md")]).toEqual([`# Memory\n\n${OTHER}\n`, `${PARAPHRASE}\n`]);
});

it("FN8 a real older backup restores only notebook lines outside the later Forget", { timeout: 240_000 }, async () => {
  const cli = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const instance = { driver: "claudeAgent", config: { cli } };
  const config = { engineDiscovery: "explicit", instances: { claude: instance } };
  const firstBicycle = { ...PRESS, id: "fixture-earlier-bicycle" };
  notebooks(); fact(); fact(firstBicycle.id, OTHER); fact(PRESS_OTHER.id, OTHER);
  const quote = `The note reads: “${OTHER}”`;
  const bot = await onServer(async action => {
    const made = await action({ name: "Fixture gardener", modelSelection, requireAvailableModel: true }, "/api/bots");
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await action(PRESS)).status).toBe(200);
    expect((await action(firstBicycle)).status).toBe(200);
    return made.body.bot as { id: string; threadId: string };
  }, roster, { config });
  writeMemoryFile(bot.id, `# Memory\n\n${LINE}\n${OTHER}\n${quote}\n${PARAPHRASE}\n`);
  await stopWalMaintenance(); closeDatabase();
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-archive-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    expect((await onServer(action => action(PRESS_OTHER), roster, { existing: true })).status).toBe(200);
    expect(read(bot.id)).not.toContain(OTHER);
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    const configPath = join(DATA_DIR, "config.json"), restored = JSON.parse(readFileSync(configPath, "utf8"));
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    const dump = join(root, "first-prompt.json");
    writeFileSync(configPath, JSON.stringify({ ...restored, instances: { ...restored.instances, claude: { ...instance, environment: { FAKE_CLAUDE_DUMP: dump } } } }));
    const next = await onServer(async action => {
      expect((await action({ action: "configure", mode: "active" })).status).toBe(200);
      const patched = await action({ modelSelection, computer: "off" }, `/api/bots/${bot.id}`, "PATCH");
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      const answer = await action({ sendId: "fixture-prompt-after-restore", threadId: bot.threadId, text: "Please describe the garden." }, `/api/bots/${bot.id}/messages`);
      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      for (let i = 0; !existsSync(dump) && i < 200; i++) await sleep(100);
      expect(existsSync(dump)).toBe(true);
      const received = JSON.parse(readFileSync(dump, "utf8"));
      return `${received.systemPrompt}\n${JSON.stringify(received.prompt)}`;
    }, roster, { existing: true });
    expect([next.includes(LINE), next.includes(PARAPHRASE), next.includes(OTHER)]).toEqual([true, true, false]);
    expect(read(bot.id)).toBe(`# Memory\n\n${LINE}\nThe note reads: “”\n${PARAPHRASE}\n`);
  } finally { removeTempDirSync(root); }
});

it("FN9 another Forget finishes the interrupted pass and keeps the line re-told after a completed pass", { timeout: 240_000 }, async () => {
  const third = { ...PRESS, id: "fixture-flower" }, flower = "The lily is by the pond.";
  notebooks(); fact(); fact(PRESS_OTHER.id, OTHER); fact(third.id, flower);
  expect((await onServer(action => action(PRESS))).status).toBe(200);
  writeMemoryFile("finch", `# Memory\n\n${LINE}\n${flower}\n`);
  const topic = join(notebookRoot("wren"), "memory", "house.md");
  writeFileSync(topic, `## House\n\n${OTHER}\n`);
  await interruptNotebookSweep(PRESS_OTHER);
  expect(readFileSync(topic, "utf8")).toContain(OTHER);
  expect((await onServer(action => action(third))).status).toBe(200);
  expect([read("finch"), readFileSync(topic, "utf8")]).toEqual([`# Memory\n\n${LINE}\n`, "## House\n\n"]);
});

// Runs only where /strict is a real small mount (it-remote IT_DOCKER_EXTRA "--tmpfs /strict:size=256m"); elsewhere there is no disk to fill.
const STRICT = "/strict";
const strict = (() => { try { return existsSync(STRICT) && statfsSync(STRICT).blocks * statfsSync(STRICT).bsize < 1024 ** 3; } catch { return false; } })();
it.skipIf(!strict)("FN5 a disk below the write floor refuses the Forget before anything is written; with room again the press finishes", { timeout: 300_000 }, async () => {
  notebooks(); fact();
  closeDatabase(); await stopWalMaintenance();
  // the same home on the small filesystem (the notebooks live under the data folder)
  expect(notebookRoot("finch").startsWith(DATA_DIR)).toBe(true);
  const home = join(STRICT, "fn5home"), data = join(home, ".murage"), at = (bot: string, ...parts: string[]) => readFileSync(join(data, notebookRoot(bot).slice(DATA_DIR.length), ...(parts.length ? parts : ["MEMORY.md"])), "utf8");
  rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }); cpSync(DATA_DIR, data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(data, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: `Fixture ${bot.id}`, tasks: [] }))));
  writeFileSync(join(data, "groups.json"), "[]");
  const port = await freePortBlock([0, 1], 19_961, 200), run = startServer(home, port, { MURAGE_DATA_DIR: data });
  const fill = join(STRICT, "fn5fill");
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port), press = async () => { const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers, body: JSON.stringify(PRESS) }); return { status: response.status, body: await response.json() as Record<string, unknown> }; };
    const free = () => { const s = statfsSync(STRICT); return Number(s.bavail) * Number(s.bsize); };
    writeFileSync(fill, Buffer.alloc(Math.max(0, free() - 32 * 1024 * 1024)));
    const refused = await press();
    // the behavioural assertions: refused with the disk refusal, nothing forgotten, every notebook as it was
    expect(refused.status, JSON.stringify(refused.body)).toBe(507);
    expect(at("finch")).toBe(FINCH);
    expect(at("wren", "memory", "house.md")).toBe(WREN_TOPIC);
    rmSync(fill, { force: true });
    let done = await press(); for (let tries = 0; tries < 5 && done.status === 503 && done.body?.code === "DATABASE_BUSY" && done.body?.retryable === true; tries++) { await sleep(1000 * Number(done.body.retryAfterSeconds ?? 1)); done = await press(); } // the low-disk verdict is re-read about once a second (wal-maintenance.ts header()), so a press just after the room returns can get the retryable busy reply (same on ec55eb8f389): press again after its Retry-After, at most 5 times
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(at("finch")).toBe(`# Memory\n\n- The plant on my desk is a fern.\n`);
    expect(at("robin")).toBe(ROBIN);
  } finally {
    rmSync(fill, { force: true });
    run.child.kill("SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
    rmSync(home, { recursive: true, force: true });
  }
});

it("FN10 restore carries completed file sweeps forward across the backup boundary", { timeout: 240_000 }, async () => {
  const third = { ...PRESS, id: "fixture-flower" }, flower = "The lily is by the pond.";
  notebooks(); fact(); fact(PRESS_OTHER.id, OTHER); fact(third.id, flower);
  writeFileSync(join(notebookRoot("wren"), "memory", "house.md"), `## House\n\n${LINE}\n${OTHER}\n`);
  await interruptNotebookSweep(PRESS);
  writeMemoryFile("finch", `# Memory\n\n${LINE}\n${OTHER}\n`);
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-interrupted-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    expect((await onServer(action => action(PRESS))).status).toBe(200);
    await interruptNotebookSweep(PRESS_OTHER);
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    const afterRestore = [read("finch"), read("wren", "memory", "house.md")];
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    writeMemoryFile("finch", `# Memory\n\n${LINE}\n${OTHER}\n${flower}\n`);
    expect((await onServer(action => action(third), roster, { existing: true })).status).toBe(200);
    // The topic still owed the first press. The editor saved the first line again on the completed bot.
    expect([...afterRestore, read("finch")]).toEqual([`# Memory\n\n${LINE}\n`, `## House\n\n`, `# Memory\n\n${LINE}\n${OTHER}\n`]);
  } finally { removeTempDirSync(root); }
});

it("FN20 Undo finishes only the remaining notebooks of the original", { timeout: 300_000 }, async () => {
  notebooks(); fact(); fact(PRESS_OTHER.id, OTHER);
  await interruptNotebookSweep(PRESS);
  writeMemoryFile("finch", FINCH);
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-edit-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    expect((await onServer(action => action(PRESS_OTHER), roster, { existing: true })).status).toBe(200);
    closeDatabase(); await stopWalMaintenance();
    expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
    resetDataRootsForTest();
    expect([read("finch"), read("wren", "memory", "house.md")]).toEqual([FINCH, "## House\n\n* The boiler is in the hall.\n"]);
  } finally { removeTempDirSync(root); }
});

it("FN11 restore sweeps the notebooks alongside a regular file in the workspaces folder", { timeout: 240_000 }, async () => {
  notebooks(); fact();
  await onServer(async () => {});
  const extra = join(DATA_DIR, "workspaces", "owner-notes"), text = "Plant care instructions.";
  writeFileSync(extra, text);
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-extra-file-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    expect((await onServer(action => action(PRESS))).status).toBe(200);
    const observed = await restoreInstallation(DATA_DIR, archive, backup.sha256).then(
      result => [result.status, read("finch"), readFileSync(extra, "utf8")],
      (error: Error) => [error.message],
    );
    expect(observed).toEqual(["restored-review-required", "# Memory\n\n- The plant on my desk is a fern.\n", text]);
  } finally { removeTempDirSync(root); }
});

it("FN12 restore replays the owner notebook sweep without widening a stored-only Forget", { timeout: 240_000 }, async () => {
  fact(); fact(PRESS_OTHER.id, OTHER);
  for (const bot of ["finch", "wren"]) writeMemoryFile(bot, `# Memory\n\n${LINE}\n${OTHER}\n`);
  await onServer(async () => {});
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-scope-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    await onServer(async action => {
      const source = await action({ action: "forget", kind: "source", id: "message:finch-direct:m-fixture-juniper" });
      expect(source.status, JSON.stringify(source.body)).toBe(200);
      expect(read("wren")).toContain(LINE);
      expect((await action(PRESS_OTHER)).status).toBe(200);
    });
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    expect([read("wren").includes(LINE), read("finch").includes(OTHER), read("wren").includes(OTHER)]).toEqual([true, false, false]);
  } finally { removeTempDirSync(root); }
});

// Train 7 (ASTRA q1026-train7 108bb2fccd High, MAIN-RULING :33090): an Undo carries the restored copy's Forgets back into the original
// (restore.ts carryRestoredMemoryDeletions, fix/1026-ownrestore). A Forget pressed in the restored copy swept the copy's notebooks only; the
// original's notebook files still held the line and the carried tombstone came in completed, so nothing swept them again and the bot's next
// prompt read the forgotten line. The Undo now sweeps the original's notebook files as the forward restore sweeps the backup's.
it("FN13 an Undo after a Forget in the restored copy takes the line out of the original's notebook files and the next prompt", { timeout: 240_000 }, async () => {
  notebooks(); fact();
  await onServer(async () => {});
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-undo-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    expect((await onServer(action => action(PRESS), roster, { existing: true })).status, "setup: the Forget in the restored copy is answered").toBe(200);
    expect(read("finch").includes(LINE), "setup: the Forget swept the restored copy's notebook").toBe(false);
    closeDatabase(); await stopWalMaintenance();
    expect(rollbackInstallationRestore(DATA_DIR).status, "setup: the Undo").toBe("rolled-back");
    resetDataRootsForTest();
    expect([read("finch").includes(LINE), read("wren").includes("Juniper"), read("wren", "memory", "house.md").includes(LINE), read("robin"), prompt("finch").includes("Juniper is the spare-room code")],
      "the original's notebooks and the next prompt hold no forgotten line after the Undo, a similar line keeps every byte").toEqual([false, false, false, ROBIN, false]);
  } finally { removeTempDirSync(root); }
});

// Two computers that began as copies of one home count their own presses, so the same or a higher count on one says nothing about the other.
it.each(["restore", "undo"] as const)("FN16 two homes that began as one: a %s across them keeps what the owner did on each", { timeout: 300_000 }, async way => {
  const flower = "The lily is by the pond.", others = ["fixture-flower", "fixture-bicycle"];
  notebooks(); fact(); fact(others[0], flower); fact(others[1], OTHER);
  writeMemoryFile("finch", `# Memory\n\n- ${LINE}\n- ${flower}\n- ${OTHER}\n- ${PARAPHRASE}\n`);
  await onServer(async () => {}); closeDatabase(); await stopWalMaintenance();
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-twin-")), first = join(root, "first"), twin = join(root, "twin");
  const swap = (from: string) => { removeTempDirSync(DATA_DIR); cpSync(from, DATA_DIR, { recursive: true }); resetDataRootsForTest(); };
  const epoch = (dir: string) => { const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true }); try { return Number(db.prepare("SELECT deletion_epoch AS n FROM memory_meta").get()!.n); } finally { db.close(); } };
  try {
    cpSync(DATA_DIR, first, { recursive: true });
    // the second computer: two other presses, then its backup
    for (const id of others) expect((await onServer(action => action({ ...PRESS, id }), roster, { existing: true })).status).toBe(200);
    closeDatabase(); await stopWalMaintenance();
    const archive = join(root, "backup.zip"), backup = await writeInstallationArchive(DATA_DIR, archive);
    cpSync(DATA_DIR, twin, { recursive: true });
    // the first computer: this press only
    swap(first);
    expect((await onServer(action => action(PRESS), roster, { existing: true })).status).toBe(200);
    closeDatabase(); await stopWalMaintenance();
    expect(epoch(twin), "setup: the second computer's count is not lower").toBeGreaterThanOrEqual(epoch(DATA_DIR));
    if (way === "restore") await restoreInstallation(DATA_DIR, archive, backup.sha256);
    else { carryRestoredMemoryDeletions(DATA_DIR, twin, { activated: true }); swap(twin); }
    resetDataRootsForTest();
    expect([read("finch"), read("wren"), read("wren", "memory", "house.md"), read("robin")])
      .toEqual([`# Memory\n\n- ${PARAPHRASE}\n`, `# Notes\n\nWren waters the fern on Fridays.\n`, `## House\n\n* The boiler is in the hall.\n`, ROBIN]);
  } finally { removeTempDirSync(root); }
});

// The bot's own memory_forget (routes.ts) and the Memory screen's press, on two computers that began as one home. `tell` is the owner saying the
// line again in the chat and the bot noting it. The last of the owner's words about the line decides.
type Step = "forget" | "tell" | "routine" | "others" | "copy" | "forget in 1.0.26";
const TWINS: Array<[string, Array<["first" | "twin", Step]>, boolean]> = [
  ["forgotten and told again on the backup's computer, then forgotten on this one", [["twin", "forget"], ["twin", "tell"], ["first", "forget"]], false],
  ["forgotten here first, then forgotten and told again there", [["first", "forget"], ["twin", "forget"], ["twin", "tell"]], true],
  ["forgotten there, forgotten here, then told again there", [["twin", "forget"], ["first", "forget"], ["twin", "tell"]], true],
  ["told again there, forgotten here, then only a routine's prompt says it there", [["twin", "forget"], ["twin", "tell"], ["first", "forget"], ["twin", "routine"]], false],
  ["told again there, forgotten here, then the owner writes of something else there", [["twin", "forget"], ["twin", "tell"], ["first", "forget"], ["twin", "others"]], false],
];
// one computer: 1.0.26 counts a stamp on from the last one, which is no time
const STEPPED_BACK: typeof TWINS = [["forgotten, told again, backed up, stepped back and forgotten in 1.0.26", [["first", "forget"], ["first", "tell"], ["twin", "copy"], ["first", "forget in 1.0.26"]], false]];
for (const by of ["bot", "screen"] as const) for (const way of ["restore", "undo"] as const) it.each(by === "bot" ? [...TWINS, ...STEPPED_BACK] : TWINS)(`FN17 [${by}, ${way}] %s`, { timeout: 300_000 }, async (_name, steps, stays) => {
  notebooks(); fact(); fact("fixture-again");
  closeDatabase(); await stopWalMaintenance();
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-last-")), homes = { first: join(root, "first"), twin: join(root, "twin") };
  const swap = (from: string) => { removeTempDirSync(DATA_DIR); cpSync(from, DATA_DIR, { recursive: true }); resetDataRootsForTest(); };
  try {
    for (const at of Object.values(homes)) cpSync(DATA_DIR, at, { recursive: true });
    for (const [at, step] of steps) {
      swap(homes[step === "copy" ? "first" : at]);
      const said = (id: string, text: string, by: object) => { const now = Date.now(); database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES('finch-direct',?,?,'user','text',?,?)").run(id, now, text, JSON.stringify({ id, role: "user", kind: "text", text, at: now, ...by })); };
      if (step === "routine") said("m-routine", `Morning note: ${LINE}`, { automated: true });
      else if (step === "others") said("m-others", "Junipers grow in the spare-rooms, codename garden.", { origin: "desktop" });
      else if (step === "forget in 1.0.26") {
        const last = Number(database().prepare("SELECT max(cursor) AS n FROM transcript_index_state WHERE name LIKE 'forgotten_requester_1026:%'").get()!.n);
        await forgetByBot("finch", "fixture-again");
        database().prepare("UPDATE transcript_index_state SET cursor=? WHERE name LIKE 'forgotten_requester_1026:%'").run(last + 1);
      } else if (step === "forget") {
        if (by === "screen") expect((await onServer(action => action(PRESS))).status).toBe(200);
        else await forgetByBot("finch", "fixture-juniper");
      } else if (step === "tell") {
        // in the owner's own words; the bot notes it as it did before
        said("m-again", "The code of the spare-room is Juniper again, please.", { origin: "desktop" });
        writeMemoryFile("finch", FINCH);
        await sleep(5);
      }
      closeDatabase(); await stopWalMaintenance();
      removeTempDirSync(homes[at]); cpSync(DATA_DIR, homes[at], { recursive: true });
    }
    swap(homes.twin);
    expect(read("finch").includes(LINE), "setup: the backup's notebook holds the line").toBe(true);
    if (way === "restore") {
      const archive = join(root, "backup.zip"), backup = await writeInstallationArchive(DATA_DIR, archive);
      swap(homes.first);
      expect(read("finch").includes(LINE), "setup: forgotten on this computer").toBe(false);
      await restoreInstallation(DATA_DIR, archive, backup.sha256);
    } else { carryRestoredMemoryDeletions(homes.first, homes.twin, { activated: true }); swap(homes.twin); }
    resetDataRootsForTest();
    expect({ line: read("finch").includes(LINE), fern: read("finch").includes("fern"), robin: read("robin") }).toEqual({ line: stays, fern: true, robin: ROBIN });
  } finally { removeTempDirSync(root); }
});
/** What memory_forget does for one saved memory (routes.ts): the store's commit with this bot as the line's requester, then this bot's notebook. */
async function forgetByBot(bot: string, id: string) {
  forgetMemory(ownerMemoryTicket(), { kind: "record", id }, false, tx => keepLineForgetRequester(tx, [...forgottenLineKeys(LINE), ...heldLineKeys(LINE)], bot, true));
  finishNotebookForgetsAtStart(roster);
  await new Promise(resolve => setTimeout(resolve, 5));
}

it("Restoring a pre-Forget archive preserves independent replies for bot reads", { timeout: 240_000 }, async () => {
  notebooks(); fact(); fact("fixture-reply", `Reminder: “${LINE}”`);
  await onServer(async () => {});
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-copy-"));
  const check = () => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      const thread = "finch-direct", id = "m-fixture-reply";
      expect.soft(db.prepare("SELECT text FROM memory_records WHERE id=? AND version=1").get(PRESS.id)?.text, "selected record").toBe("");
      expect.soft(String(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=?").get(`message:${thread}:m-${PRESS.id}`)?.payload), "own source").not.toContain(LINE);
      expect(db.prepare("SELECT text FROM messages WHERE thread_id=? AND id=?").get(thread, id)?.text).toContain(LINE);
      expect.soft(forgottenForEngine(db, thread).message(id), "independent chat").toBe(false);
      expect.soft(String(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=?").get(`message:${thread}:${id}`)?.payload), "independent payload").toContain(LINE);
    } finally { db.close(); }
  };
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    expect((await onServer(action => action(PRESS), roster, { existing: true })).status).toBe(200);
    check();
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    check();
  } finally { removeTempDirSync(root); }
});

it("A carried Forget preserves short mentions and the rest of a longer note", { timeout: 240_000 }, async () => {
  const keep = "Pick up Anna from school at 3";
  const mixed = keep + ". " + LINE;
  writeMemoryFile("finch", `# Memory\nAnna\n${mixed}\n`);
  fact("fixture-pickup", keep);
  fact("fixture-name", "Anna");
  const {id,version} = await onServer(async action => {
    const preview = await action({action:"import-preview",selections:[{kind:"bot",botId:"finch"}]});
    expect(preview.status).toBe(200);
    expect((await action({action:"import-commit",previewId:preview.body.previewId})).status).toBe(200);
    const saved = await action({action:"remember",actionId:"mixed-pickup",text:mixed});
    const pin = saved.body.record as {id:string;version:number};
    expect((await action({action:"pin",id:pin.id,version:pin.version,pinned:true})).status).toBe(200);
    const chosen = await action({action:"remember",actionId:"picked-lines",text:"Anna\n"+LINE});
    return chosen.body.record as {id:string;version:number};
  });
  const root = mkdtempSync(join(dirname(DATA_DIR), "forget-note-cut-"));
  const check = (phase: string) => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), {readOnly:true});
    try {
      expect.soft(read("finch"), phase+" notebook").toBe(`# Memory\n${keep}.\n`);
      const engine = forgottenForEngine(db, "finch-direct");
      expect.soft(engine.message("m-fixture-pickup"), phase+" mention").toBe(false);
      expect.soft(engine.message("m-fixture-name"), phase+" equal").toBe(false);
      const note = (where: string) => String(db.prepare("SELECT group_concat(text) t FROM memory_records WHERE state='active' AND "+where).get()?.t);
      expect.soft(note("owner_pinned=1"), phase+" pin").toBe(keep+".");
      const imported = note("id LIKE 'legacy:%'");
      expect.soft(imported, phase+" imported").toContain(keep);
      expect.soft(imported, phase+" removed").not.toContain("Juniper");
    } finally { db.close(); }
  };
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    expect((await onServer(action => action({...PRESS,id,revision:version}), roster, {existing:true})).status).toBe(200);
    check("live");
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    resetDataRootsForTest();
    check("restored");
  } finally { removeTempDirSync(root); }
});
