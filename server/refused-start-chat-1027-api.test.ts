// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A message refused before its engine started must not hold its chat. One real server, every engine and every way: the refused message, the
// next message, a restart of Murage, the next message. The refused one is never sent again by itself, and no chat ever has two engines.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TERMS_VERSION } from "../shared/terms.ts";
import { boot, call, until, type World } from "./testing/bots-route.http-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const stand = (name: string) => fileURLToPath(new URL(`./testing/${name}`, import.meta.url));
const ACP = stand("fake-acp-cli.ts");
const STAND: Record<string, string> = { claudeAgent: stand("fake-claude-cli.ts"), codex: stand("fake-codex-app-server.ts"), piAgent: stand("fake-pi-cli.ts"), museCode: stand("fake-muse-cli.ts"), antigravityAgent: stand("fake-agy-cli.ts") };
type Way = "missing" | "no-version" | "too-old" | "timed-out" | "settings" | "bare-model" | "no-server" | "stopped" | "second-waits" | "saved" | "quit" | "killed" | "late" | "private-folder";
/** `text`: the stand-in answers in words once it is well; the others only have to take the message up (a line of their own). */
interface Row { id: string; driver: string; way: Way; place?: "room" | "project"; text?: true; environment?: Record<string, string>; thenStop?: true }
const claude = (way: Way, place?: Row["place"]): Row => ({ id: `claude-${way}${place ? `-${place}` : ""}`, driver: "claudeAgent", way, text: true, ...(place ? { place } : {}) });
const missing = (driver: string, environment: Record<string, string> = {}): Row => ({ id: `${driver.toLowerCase()}-missing`, driver, way: "missing", environment: { FAKE_ACP_MODELS: "fixture-model", ...environment } });
/** Refused in the first step; the last three need a step of their own. */
const FIRST: Row[] = [
  claude("missing"), claude("no-version"), claude("too-old"), claude("timed-out"), claude("settings"),
  claude("late"), claude("no-version", "room"), claude("no-version", "project"), claude("stopped"), claude("second-waits"),
  { id: "pi-bare-model", driver: "piAgent", way: "bare-model" }, { ...missing("piAgent"), id: "pi-too-old", way: "too-old", text: true }, { ...missing("piAgent"), text: true }, { ...missing("codex"), text: true },
  missing("fuigoAgent"), missing("opencodeGo", { OPENCODE_API_KEY: "fixture" }), missing("qwenAgent"), missing("hermesAgent"), missing("grokAgent"), missing("copilotAgent"),
  missing("museCode"), missing("antigravityAgent", { FAKE_AGY_RUN_HOOKS: "1" }), { id: "chat-no-server", driver: "openai-compat", way: "no-server" },
  { ...claude("too-old"), id: "claude-then-stop", thenStop: true }, { ...missing("antigravityAgent", { FAKE_AGY_RUN_HOOKS: "1" }), id: "antigravity-then-stop", thenStop: true },
];
const ROWS = [...FIRST, claude("saved"), claude("quit"), claude("killed"), claude("private-folder")];
interface Chat { botId: string; threadId: string; groupId?: string }
type Line = { role: string; kind: string; text?: string; tool?: { name: string; ok?: boolean } };
const posix = process.platform !== "win32";
let world: World, dir: string;
const chats = new Map<string, Chat>();
/** How long the message after a Stop on a finished refusal waited for its answer, with nothing else running. */
const waited = new Map<string, number>();
/** What each chat did, by message: read by the rows below. */
const seen = new Map<string, Record<string, { taken: boolean; reply: boolean; owed: number }>>();
const at = (row: Row, name: string) => join(dir, row.id, name);

/** The engines whose program looks at the closing debt before it runs. */
const WITNESS = new Set(["claudeAgent", "piAgent", "qwenAgent", "grokAgent"]);
/** The stand-in behind a starter. `bad` makes its version check fail; another `build` reads as a new program, so a remembered answer is asked for again. */
function starter(row: Row, build: string) {
  writeFileSync(at(row, "cli"), `#!/bin/sh
# ${build}
if [ "$1" = --version ] && [ -e '${at(row, "bad")}' ]; then
  way=$(cat '${at(row, "bad")}'); echo asked >> '${at(row, "asked")}'
  case "$way" in old) echo 0.0.1; exit 0;; late) rm '${at(row, "cli")}' '${at(row, "bad")}'; echo "2.1.295 (Claude Code)"; exit 0;; hang) rm '${at(row, "bad")}'; exec sleep 30;; wait) sleep 3; exit 1;; *) exit 1;; esac
fi
case " $* " in *" --permission-mode "*)
  for pid in $(cat '${at(row, "engines")}' 2>/dev/null); do kill -0 "$pid" 2>/dev/null && echo "$pid beside $$" >> '${at(row, "two")}'; done
  echo $$ >> '${at(row, "engines")}';;
esac
${WITNESS.has(row.driver) ? `case " $* " in ${row.driver === "claudeAgent" ? '*" --permission-mode "*' : '" --version "'})${row.driver === "claudeAgent" ? "" : ";; *)"} '${process.execPath}' --no-warnings '${join(dir, "debt.mjs")}' '${at(row, "chat")}' '${at(row, "debts")}';; esac` : ""}
exec '${process.execPath}' --no-warnings --experimental-strip-types '${STAND[row.driver] ?? ACP}' "$@"
`);
  chmodSync(at(row, "cli"), 0o755);
}
const lines = async (row: Row) => (await call(world, "GET", `/api/threads/${chats.get(row.id)!.threadId}/messages?limit=80`)).body.messages as Line[];
const after = async (row: Row, text: string) => { const all = await lines(row), from = all.findIndex(line => line.role === "user" && line.text === text); return from < 0 ? [] : all.slice(from + 1); };
/** Turns whose engine still has to close: from its start ('owned') until its close is on record. Read at 'pending' alone, an answer whose turn has
 * not ended yet would look free. */
const owed = (row: Row) => {
  const db = new DatabaseSync(join(world.home, ".murage", "messages.db"), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' AND status IN ('owned','pending')").get(chats.get(row.id)!.threadId) as { n: number }).n); } finally { db.close(); }
};
/** A kept connection may be closed by the server just as a request takes it, so every request has its own. */
async function start(options: Parameters<typeof boot>[2]) { world = await boot(false, null, options); world.headers.connection = "close"; }
async function send(row: Row, text: string) {
  const chat = chats.get(row.id)!, sendId = `refused-start-${row.id}-${text}`;
  const sent = await call(world, "POST", chat.groupId ? `/api/groups/${chat.groupId}/messages` : `/api/bots/${chat.botId}/messages`, { threadId: chat.threadId, text, sendId });
  expect(sent.status, `${row.id} ${text}`).toBeLessThan(300);
}
const own = (line: Line) => line.role === "bot" && (line.kind === "text" || line.tool?.ok === false);
/** Waits until the message has an answer of its own; what is still silent at the end of the wait is recorded as it is. */
async function watch(rows: Row[], text: string, ms: number) {
  await Promise.all(rows.map(async row => {
    const good = async () => { const found = await after(row, text); return row.text && text !== "one" ? found.some(line => line.role === "bot" && line.kind === "text") : found.some(own); };
    await until(async () => await good() && owed(row) === 0, text, ms).catch(() => {});
    const found = await after(row, text);
    seen.set(row.id, { ...seen.get(row.id), [text]: { taken: found.some(own), reply: found.some(line => line.role === "bot" && line.kind === "text"), owed: owed(row) } });
  }));
}
/** Eight chats at a time: two dozen engines starting at once measure the computer, not the chat. */
async function inTurns(rows: Row[], text: string) {
  for (let from = 0; from < rows.length; from += 8) { const some = rows.slice(from, from + 8); await Promise.all(some.map(row => send(row, text))); await watch(some, text, 25_000); }
}
const breakIt = (row: Row) => {
  if (row.way === "missing") rmSync(at(row, "cli"));
  if (row.way === "settings") writeFileSync(at(row, "settings.json"), '{ "env": ');
  const bad = ({ "no-version": "fail", "too-old": "old", "timed-out": "hang", late: "late", stopped: "wait", "second-waits": "wait", saved: "wait", quit: "wait", killed: "wait" } as Partial<Record<Way, string>>)[row.way];
  if (bad) { writeFileSync(at(row, "bad"), bad); if (row.way !== "missing") starter(row, "broken"); }
};
const mend = (row: Row) => {
  rmSync(at(row, "bad"), { force: true }); rmSync(at(row, "settings.json"), { force: true });
  // timed out: nothing about the program changes, only its answer comes this time
  if (row.way !== "no-server" && row.way !== "timed-out") starter(row, "mended");
};

beforeAll(async () => {
  if (!posix) return;
  dir = mkdtempSync(join(tmpdir(), "refused-start-"));
  // what the chat's newest turn owes on disk at the moment one of its engines is about to run
  writeFileSync(join(dir, "debt.mjs"), `import { DatabaseSync } from "node:sqlite"; import { appendFileSync, readFileSync } from "node:fs";
try { const [home, thread] = readFileSync(process.argv[2], "utf8").split("\\n"); const db = new DatabaseSync(home + "/.murage/messages.db", { readOnly: true });
const row = db.prepare("SELECT status FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' ORDER BY rowid DESC LIMIT 1").get(thread); if (row) appendFileSync(process.argv[3], row.status + "\\n"); } catch { /* no chat yet */ }
`);
  for (const row of ROWS) { mkdirSync(join(dir, row.id)); starter(row, "first"); }
  const instances = Object.fromEntries(ROWS.map(row => [row.id, row.driver === "openai-compat"
    ? { driver: row.driver, config: { url: "http://127.0.0.1:9/v1" }, environment: { OPENAI_API_KEY: "fixture" } }
    : { driver: row.driver, config: { cli: at(row, "cli"), ...(row.driver === "codex" || row.driver === "piAgent" ? { fullAuto: true } : {}) }, environment: { ...row.environment, ...(row.driver === "claudeAgent" ? { CLAUDE_CONFIG_DIR: join(dir, row.id) } : {}) } }]));
  const options = { env: { MURAGE_TERMS_ACCEPTED: TERMS_VERSION }, configure: (config: { instances: unknown }) => { config.instances = instances; } };
  await start(options);
  const listed = (await call(world, "GET", "/api/instances")).body.instances as Array<{ instanceId: string; models?: { default?: string; options?: Array<{ id: string }> } }>;
  await Promise.all(ROWS.map(async row => {
    const models = listed.find(found => found.instanceId === row.id)?.models;
    const model = row.way === "bare-model" ? "bare" : models?.default || models?.options?.[0]?.id || "fixture-model";
    const made = await call(world, "POST", "/api/bots", { name: row.id, modelSelection: { instanceId: row.id, model } });
    expect(made.status, `${row.id} ${JSON.stringify(made.body)}`).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    expect((await call(world, "PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", computer: "off", browser: false })).status).toBe(200);
    if (!row.place) { chats.set(row.id, { botId: bot.id, threadId: bot.threadId }); return; }
    const room = await call(world, "POST", "/api/groups", { name: row.id, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, ...(row.place === "project" ? { channelProject: { goal: "Prepare a draft" } } : {}) });
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    chats.set(row.id, { botId: bot.id, threadId: room.body.group.threadId, groupId: room.body.group.id });
  }));
  for (const row of ROWS) writeFileSync(at(row, "chat"), `${world.home}\n${chats.get(row.id)!.threadId}`);
  const by = (id: string) => ROWS.find(row => row.id === id)!;

  // refused at the last step before the start, with the turn's own tool servers already up: the private settings file cannot be written
  const last = by("claude-private-folder"), folder = join(world.home, ".murage", "claude-private");
  rmSync(folder, { recursive: true, force: true }); writeFileSync(folder, ""); await send(last, "one"); await watch([last], "one", 25_000);
  expect(seen.get(last.id)!.one).toMatchObject({ taken: true, reply: false }); expect(existsSync(at(last, "engines"))).toBe(false); rmSync(folder);

  for (const row of FIRST) breakIt(row);
  await Promise.all(FIRST.map(row => send(row, "one")));
  await Promise.all([
    until(() => existsSync(at(by("claude-stopped"), "asked")), "the version check a Stop meets", 20_000)
      .then(async () => { await call(world, "POST", `/api/bots/${chats.get("claude-stopped")!.botId}/interrupt`, { threadId: chats.get("claude-stopped")!.threadId }); }),
    until(() => existsSync(at(by("claude-second-waits"), "asked")), "the version check a second message meets", 20_000)
      .then(async () => { const row = by("claude-second-waits"); await send(row, "quick"); mend(row); await until(async () => (await after(row, "quick")).some(line => line.role === "bot" && line.kind === "text"), "the second message's own answer", 25_000).catch(() => {}); }),
  ]);
  const settled = FIRST.filter(row => row.way !== "stopped");
  await watch(settled, "one", 25_000);
  await until(async () => (await after(by("claude-stopped"), "one")).some(line => line.role === "bot"), "the Stop's own line", 15_000).catch(() => {});
  for (const row of FIRST) mend(row);
  // a Stop pressed when the refusal is already there: nothing runs, so nothing is waited for
  await Promise.all(FIRST.filter(found => found.thenStop).map(async row => {
    expect((await call(world, "POST", `/api/bots/${chats.get(row.id)!.botId}/interrupt`, { threadId: chats.get(row.id)!.threadId })).status).toBe(200);
    const from = Date.now(); await send(row, "two"); await watch([row], "two", 45_000); waited.set(row.id, Date.now() - from);
  }));
  // the engine settings are saved while the version check of a message still runs
  const saved = by("claude-saved"); breakIt(saved); await send(saved, "one");
  await until(() => existsSync(at(saved, "asked")), "the version check a save meets", 20_000);
  mend(saved); copyFileSync(at(saved, "cli"), at(saved, "cli-2"));
  expect((await call(world, "PATCH", "/api/instances/claude-saved", { cli: at(saved, "cli-2") })).status).toBe(200);
  const second = [...FIRST.filter(row => !row.thenStop), saved, last];
  await inTurns(second, "two");

  // Murage is killed, then quit, while the version check of a message still runs
  for (const [id, signal] of [["claude-killed", "SIGKILL"], ["claude-quit", "SIGTERM"]] as const) {
    const cut = by(id); breakIt(cut); await send(cut, "one");
    await until(() => existsSync(at(cut, "asked")), "the version check it meets", 20_000);
    const gone = new Promise(resolve => world.child.once("exit", resolve)); world.child.kill(signal); await gone;
    mend(cut);
    await start({ ...options, home: world.home });
  }
  await inTurns(ROWS, "three");
}, 240_000);
afterAll(async () => {
  if (world?.child.exitCode === null) { const gone = new Promise(resolve => world.child.once("exit", resolve)); world.child.kill("SIGTERM"); await gone; }
  if (world) await removeTempDir(world.home); if (dir) await removeTempDir(dir);
}, 30_000);

const good = (row: Row) => ({ taken: true, reply: row.text ? true : expect.any(Boolean), owed: 0 });
it.skipIf(!posix).each(ROWS.filter(row => row.way !== "quit" && row.way !== "killed"))("$id: the next message is answered, and again after a restart of Murage", row => {
  expect(seen.get(row.id)).toMatchObject({ two: good(row), three: good(row) });
});
it.skipIf(!posix).each(["claude-quit", "claude-killed"])("%s: a message whose check it cut off does not hold the chat after the start", id => {
  expect(seen.get(id)).toMatchObject({ three: { taken: true, reply: true, owed: 0 } });
});
it.skipIf(!posix)("claude-second-waits: the message sent during the check is answered in its place, once", async () => {
  const all = await lines(ROWS.find(row => row.id === "claude-second-waits")!);
  expect(all.filter(line => line.role === "user").map(line => line.text)).toEqual(["one", "quick", "two", "three"]);
  const answers = (from: string, to: string) => all.slice(all.findIndex(line => line.text === from), all.findIndex(line => line.text === to)).filter(line => line.role === "bot" && line.kind === "text").length;
  expect([answers("one", "quick"), answers("quick", "two")]).toEqual([0, 1]);
});
it.skipIf(!posix)("a refused message is never sent again by itself", async () => {
  for (const row of FIRST.filter(found => found.driver === "claudeAgent" && found.way !== "second-waits")) {
    const all = await lines(row), one = all.findIndex(line => line.text === "one"), two = all.findIndex(line => line.text === "two");
    expect(two, row.id).toBeGreaterThan(one);
    expect(all.slice(one, two).filter(line => line.role === "bot" && line.kind === "text"), row.id).toEqual([]);
    expect(all.filter(line => line.role === "user").map(line => line.text), row.id).toEqual(["one", "two", "three"]);
  }
});
it.skipIf(!posix)("no chat ever had two engines at the same time", () => {
  for (const row of ROWS.filter(found => found.driver === "claudeAgent")) {
    expect(readFileSync(at(row, "engines"), "utf8").trim(), row.id).not.toBe("");
    expect(existsSync(at(row, "two")) ? readFileSync(at(row, "two"), "utf8") : "", row.id).toBe("");
  }
});
it.skipIf(!posix)("an engine's closing debt is on disk before that engine runs", () => {
  const debts = (row: Row) => existsSync(at(row, "debts")) ? readFileSync(at(row, "debts"), "utf8").trim().split("\n") : [];
  const ran = FIRST.filter(row => !row.place && WITNESS.has(row.driver) && row.way !== "bare-model");
  expect(ran.filter(row => !debts(row).includes("owned")).map(row => [row.id, debts(row)])).toEqual([]);
  // a Claude Code engine is started for a turn only, so its program never meets a turn that has booked nothing
  expect(ran.filter(row => row.driver === "claudeAgent" && debts(row).some(debt => debt !== "owned")).map(row => [row.id, debts(row)])).toEqual([]);
});
it.skipIf(!posix).each(["claude-then-stop", "antigravity-then-stop"])("%s: a Stop after the refusal does not make the next message wait for a start that is over", id => {
  // a cancelled start holds the chat for 30 seconds
  expect(waited.get(id)).toBeLessThan(25_000);
});
