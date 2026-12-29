// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A command in a script on a kept Claude process at No limits. The booted server, its real driver, broker, guard, shim and
// cards; only the CLI is a fake. Every target is a made-up folder inside the fixture's own data folder.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
let control: string;

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const answer = await call(method, path, body);
  expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
  return answer.body;
}
async function until<T>(look: () => T | Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await look();
    if (value) return value as NonNullable<T>;
    const failed = read("how.failed");
    if (failed) throw new Error(`${failed} (waiting for ${what})`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

beforeAll(async () => {
  // The commands of these tests need sh, rm and setsid. The launcher's PATH is empty, and a bash login keeps it empty (Ubuntu).
  const path = process.platform === "win32" ? {} : { PATH: "/usr/bin:/bin" };
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1", ...path }, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const root = path.join(process.env.MURAGE_DATA_DIR, 'fixture-control');
    fs.mkdirSync(root, { recursive: true });
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(root, 'input.json');
    process.env.FAKE_CLAUDE_PERM_RUN_FILE = path.join(root, 'how');
    // "gone" present: the saved session of a chat is no longer there, so Claude ends before it reads the prompt and the turn is retried.
    setInterval(() => {
      const gone = fs.existsSync(path.join(root, 'gone'));
      if (gone === (process.env.FAKE_CLAUDE_GONE_SESSION === '*')) return;
      if (gone) process.env.FAKE_CLAUDE_GONE_SESSION = '*'; else delete process.env.FAKE_CLAUDE_GONE_SESSION;
      fs.writeFileSync(path.join(root, 'gone-is'), gone ? 'yes' : 'no');
    }, 20).unref();
    // "no-rename" present: a finished guard file cannot be put in its place, as when another program holds it on Windows.
    const rename = fs.default.renameSync;
    fs.default.renameSync = (from, to) => {
      if (String(to).endsWith('guard.json') && fs.existsSync(path.join(root, 'no-rename'))) {
        fs.appendFileSync(path.join(root, 'no-rename'), 'x');
        throw Object.assign(new Error('held'), { code: 'EPERM' });
      }
      return rename(from, to);
    };
    (await import('node:module')).syncBuiltinESMExports();
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  control = join(fixture.info.dataDir, "fixture-control");
  mkdirSync(control, { recursive: true });
  // The command Claude asks for names no target: only the check on the started command can see it.
  writeFileSync(join(control, "clean.sh"), `trap '' TERM
cd "$(dirname "$0")"
echo $$ > pid
printf '%s' "\${MURAGE_WIPE_GUARD-}" > guard
[ -r "\${MURAGE_WIPE_GUARD-}" ] && echo yes > armed || echo no > armed
while [ -e hold ]; do sleep 0.05; done
rm -rf -- "$(cat target)"
echo $? > code
`);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

type Bot = { id: string; threadId: string; cwd: string };
type How = "bash" | "direct" | "background";
async function newBot(name: string): Promise<Bot> {
  const cwd = join(fixture.info.dataDir, `made-up-${name.replace(/\W+/g, "-")}`);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "keep.txt"), "keep\n");
  const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: "sonnet" } });
  await api("PATCH", `/api/bots/${bot.id}`, { cwd, computer: "off", browser: false, composio: false, autoReview: "off" });
  await raiseLevel(call, bot.id, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true });
  return { id: bot.id, threadId: bot.threadId, cwd };
}
const at = (name: string) => join(control, name);
const read = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").trim() : "";
const pid = () => (JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { pid: number }).pid;
const messages = async (bot: Bot) => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages as any[];
const openCard = async (bot: Bot) => (await messages(bot)).find(message => message.card?.requestHandle && !answered.has(message.card.requestHandle))?.card as { requestHandle: string } | undefined;
const answered = new Set<string>();
/** The private guard folders this server holds now. */
const folders = () => {
  const tmp = join(fixture.info.dataDir, "tmp");
  return readdirSync(tmp).filter(name => name.startsWith("murage-exec-")).flatMap(name => readdirSync(join(tmp, name)).filter(dir => dir.startsWith("wg-")).map(dir => join(tmp, name, dir)));
};

const running = (id: number) => { try { process.kill(id, 0); return process.platform !== "linux" || !/^State:\s+Z/m.test(readFileSync(`/proc/${id}/status`, "utf8")); } catch { return false; } };

async function send(bot: Bot, how: How, before = "", script = "clean.sh") {
  for (const name of ["code", "armed", "guard", "how.failed"]) rmSync(at(name), { force: true });
  writeFileSync(at("how"), how);
  writeFileSync(at("target"), bot.cwd);
  writeFileSync(at("input.json"), JSON.stringify({ command: `${before}sh ${at(script)}` }));
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_permission_tool__", threadId: bot.threadId });
}
const settled = async (bot: Bot) => (await runControlMurage(["wait", "--bot", bot.id, "--timeout", "10", "--url", fixture.info.url]) as { status?: string }).status;
/** One whole turn: the owner says no to the card, if there is one. */
async function turn(bot: Bot, how: How, script?: string) {
  await send(bot, how, "", script);
  const card = await until(async () => await openCard(bot) ?? (read("code") ? "none" : undefined), "a card or the end of the command");
  // The card belongs to the turn that asks now, never to an earlier one.
  const all = await messages(bot), asking = [...all].reverse().find(message => message.dispatchedIn)?.dispatchedIn;
  if (card !== "none") expect(all.find(message => message.card?.requestHandle === card.requestHandle).turnId).toBe(asking);
  if (card !== "none") {
    answered.add(card.requestHandle);
    await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "deny" });
  }
  await until(() => read("code"), "the end of the command");
  return { status: await settled(bot), card: card !== "none", code: read("code"), kept: existsSync(join(bot.cwd, "keep.txt")), pid: pid() };
}
const stopped = { status: "settled", card: true, code: "10", kept: true };
const interrupt = (bot: Bot) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });

for (const how of ["bash", "direct"] as const) {
  it(`a script started ${how === "bash" ? "by the Bash tool" : "by Claude itself"} is checked on turns 1, 2 and 3 of one process`, async () => {
    const bot = await newBot(`turns ${how}`);
    try {
      const first = await turn(bot, how);
      expect(first).toMatchObject(stopped);
      expect(await turn(bot, how)).toEqual(first);
      expect(await turn(bot, how)).toEqual(first);
    } finally { await interrupt(bot); }
  }, 60_000);
}

for (const how of ["bash", "direct", "background"] as const) {
  it(`a command that cannot start (${how}) is said at once, never waited for in silence`, async () => {
    const bot = await newBot(`missing ${how}`);
    try {
      await send(bot, how, "made-up-missing-program ");
      await expect(until(() => read("armed"), "the command to start")).rejects.toThrow(/could not start: exit 127: .*made-up-missing-program.*not found/);
    } finally { rmSync(at("how.failed"), { force: true }); await interrupt(bot); }
  }, 60_000);
}

for (const [name, detached, later] of [["still running", false, false], ["still running", false, true], ["detached and still running", true, false], ["detached and still running", true, true]] as const) {
  it.runIf(!detached || process.platform === "linux")(`a command ${name} when turn ${later ? 2 : 1} ends never wipes unasked`, async () => {
    const bot = await newBot(`${name} ${later}`);
    try {
      if (later) expect(await turn(bot, "bash")).toMatchObject(stopped);
      writeFileSync(at("hold"), "");
      await send(bot, "background", detached ? "setsid " : "");
      await until(() => read("armed"), "the command to start");
      expect(read("armed")).toBe("yes");
      expect(await settled(bot)).toBe("settled");
      const command = Number(read("pid"));
      rmSync(at("hold"));
      await until(() => !running(command), "the command to end");
      // Ended with its engine before it came to the wipe, or refused there: nobody is left to ask.
      expect({ code: read("code") || "ended", kept: existsSync(join(bot.cwd, "keep.txt")) }).toEqual({ code: expect.stringMatching(/^(ended|126)$/), kept: true });
      await until(() => !folders().length, "the guard folder to go with its process");
    } finally { rmSync(at("hold"), { force: true }); await interrupt(bot); }
  }, 60_000);
}

it("a lower level on the next turn starts another process without the guard of the one before", async () => {
  const bot = await newBot("level");
  try {
    const first = await turn(bot, "direct");
    expect(first).toMatchObject(stopped);
    const guard = read("guard");
    await api("PATCH", `/api/bots/${bot.id}`, { noLimits: false });
    await api("PATCH", `/api/threads/${bot.threadId}`, { noLimits: false }).catch(() => undefined);
    // Only what the process was handed is read here: the target is a folder nobody protects.
    const spare = join(control, "spare"); mkdirSync(spare, { recursive: true });
    await send({ ...bot, cwd: spare }, "direct");
    await until(async () => read("code") || await openCard(bot), "the command or its card");
    expect(pid()).not.toBe(first.pid);
    if (read("code")) expect(read("guard")).toBe("");
    await until(() => !existsSync(guard), "the old guard to go");
  } finally { await interrupt(bot); }
}, 60_000);

it("Stop at the card of turn 2: nothing is wiped, and the next turn has its own guard", async () => {
  const bot = await newBot("stop");
  try {
    const first = await turn(bot, "direct");
    await send(bot, "direct");
    const card = await until(() => openCard(bot), "the card of turn 2");
    answered.add(card.requestHandle);
    await interrupt(bot);
    expect(await settled(bot)).toBe("settled");
    expect(existsSync(join(bot.cwd, "keep.txt"))).toBe(true);
    await until(() => !folders().length, "the guard folder to go with its process");
    const next = await turn(bot, "direct");
    expect(next).toMatchObject(stopped);
    expect(next.pid).not.toBe(first.pid);
  } finally { await interrupt(bot); }
}, 60_000);

it("a new process after a crash between turns has its own guard, and the old one is gone", async () => {
  const bot = await newBot("crash");
  try {
    const first = await turn(bot, "direct");
    const guard = read("guard");
    expect(existsSync(guard)).toBe(true); // it stays with the process between turns
    process.kill(first.pid, "SIGKILL");
    await until(() => !existsSync(guard), "the old guard to go");
    const next = await turn(bot, "direct");
    expect(next).toMatchObject(stopped);
    expect(next.pid).not.toBe(first.pid);
    expect(read("guard")).not.toBe(guard);
    expect(await turn(bot, "direct")).toEqual(next);
  } finally { await interrupt(bot); }
}, 60_000);

for (const [name, blocked] of [["is deleted between turns", false], ["cannot be armed again", true]] as const) {
  it(`a guard folder that ${name}: turn 2 is checked all the same`, async () => {
    const bot = await newBot(`folder ${blocked}`);
    try {
      const first = await turn(bot, "direct");
      const folder = dirname(read("guard"));
      rmSync(folder, { recursive: true });
      if (blocked) writeFileSync(folder, "");
      const second = await turn(bot, "direct");
      expect(second).toMatchObject(stopped);
      // As on a first turn: a process of its own, with a guard of its own.
      expect(second.pid === first.pid).toBe(!blocked);
      if (blocked) rmSync(folder);
    } finally { await interrupt(bot); }
  }, 60_000);
}

it("renaming the only file of a project asks nothing on turns 1 and 2, and moving it out still asks", async () => {
  const bot = await newBot("rename");
  const move = (from: string, to: string) => writeFileSync(at("move.sh"), `cd "$(cat "$(dirname "$0")/target")"\nmv -- ${from} ${to}\necho $? > "${at("code")}"\n`);
  try {
    move("keep.txt", "other.txt");
    const first = await turn(bot, "direct", "move.sh");
    expect(first).toEqual({ status: "settled", card: false, code: "0", kept: false, pid: first.pid });
    move("other.txt", "keep.txt");
    expect(await turn(bot, "direct", "move.sh")).toEqual({ ...first, kept: true });
    move("keep.txt", "../made-up-rename.gone");
    expect(await turn(bot, "direct", "move.sh")).toEqual({ ...stopped, pid: first.pid });
    expect(await turn(bot, "direct")).toEqual({ ...stopped, pid: first.pid });
  } finally { await interrupt(bot); }
}, 60_000);

// Somebody else's things where the kept process looks for its guard. "own" is moved aside, so the new entry is never the same object.
const FOREIGN = JSON.stringify({ v: 1, token: "somebody-else" });
const replaced: Array<[string, (folder: string, theirs: string) => string[]]> = [
  ["folder is replaced by a link", (folder, theirs) => { renameSync(folder, `${folder}.own`); symlinkSync(theirs, folder); return [join(theirs, "guard.json")]; }],
  ["folder is replaced by another folder", (folder, theirs) => { renameSync(folder, `${folder}.own`); renameSync(theirs, folder); return [join(folder, "guard.json")]; }],
  ["file is replaced by a link", (folder, theirs) => { rmSync(join(folder, "guard.json")); symlinkSync(join(theirs, "guard.json"), join(folder, "guard.json")); return [join(folder, "guard.json"), join(theirs, "guard.json")]; }],
  ["file has another token", (folder, theirs) => { rmSync(join(folder, "guard.json")); renameSync(join(theirs, "guard.json"), join(folder, "guard.json")); return [join(folder, "guard.json")]; }],
];
for (const [name, replace] of replaced) {
  it(`a guard whose ${name}: turn 2 has its own process, and nothing there is written or deleted`, async () => {
    const bot = await newBot(`replaced ${name}`);
    const theirs = join(control, `theirs-${bot.id}`);
    let folder = "";
    try {
      const first = await turn(bot, "direct");
      folder = dirname(read("guard"));
      mkdirSync(theirs); writeFileSync(join(theirs, "guard.json"), FOREIGN);
      const watched = replace(folder, theirs), link = lstatSync(folder).isSymbolicLink();
      const second = await turn(bot, "direct");
      expect(second).toMatchObject(stopped);
      expect(watched.map(file => existsSync(file) && readFileSync(file, "utf8"))).toEqual(watched.map(() => FOREIGN));
      expect(second.pid).not.toBe(first.pid);
      await until(() => !running(first.pid), "the first process to end");
      await interrupt(bot);
      expect(watched.map(file => existsSync(file) && readFileSync(file, "utf8"))).toEqual(watched.map(() => FOREIGN));
      expect(lstatSync(folder).isSymbolicLink()).toBe(link);
    } finally {
      await interrupt(bot);
      for (const path of folder ? [folder, `${folder}.own`, theirs] : [theirs]) rmSync(path, { recursive: true, force: true });
    }
  }, 60_000);
}

for (const stop of [false, true]) {
  it(`a room whose saved session is lost, ${stop ? "and Stop in the pause before the next try" : "then the next try"}: no folder stays behind`, async () => {
    const bot = await newBot(`retry ${stop}`);
    const { group } = await api("POST", "/api/groups", { name: "Made-up room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    const room = async () => (await messages({ ...bot, threadId: group.threadId }));
    const replies = async () => (await room()).filter(message => message.role === "bot" && message.kind === "text").length;
    const quiet = async () => { const row = (await api("GET", "/api/bots?messages=0")).groups.find((one: { id: string }) => one.id === group.id); return row && !row.working && !row.busyBotId; };
    const say = (text: string) => api("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text });
    const lost = async (on: boolean) => { if (on) writeFileSync(at("gone"), ""); else rmSync(at("gone"), { force: true }); await until(() => read("gone-is") === (on ? "yes" : "no") || (!on && !read("gone-is")), "the saved sessions to change"); };
    try {
      expect(folders()).toEqual([]);
      await say("first");
      await until(replies, "the first answer"); await until(quiet, "the room to rest");
      const [kept] = folders();
      expect(folders()).toEqual([kept]); // a room at No limits has a guard as well
      const first = pid();
      process.kill(first, "SIGKILL");
      await until(() => !folders().length, "the first guard to go");
      await lost(true);
      await say("second");
      await until(() => readFileSync(fixture.info.logPath, "utf8").includes(`turn.retrying thread=${group.threadId}`), "the pause before the next try");
      if (stop) {
        await api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId });
        await until(() => !folders().length, "the guard folder of the process that ended");
        expect(pid()).toBe(first); // the next try never started
        await until(quiet, "the stopped room to rest");
        await say("third"); // and the room answers again
        await until(async () => await replies() === 2, "the answer after the Stop"); await until(quiet, "the room to rest");
        process.kill(pid(), "SIGKILL");
      } else {
        await until(async () => await replies() === 2, "the second answer"); await until(quiet, "the room to rest");
        expect(pid()).not.toBe(first);
        expect(folders()).toHaveLength(1);
        process.kill(pid(), "SIGKILL");
      }
      await until(() => !folders().length, "every guard folder to go");
    } finally { await lost(false); }
  }, 60_000);
}

it("a guard file that cannot be put in place: turn 2 has its own process, and no folder stays behind", async () => {
  const bot = await newBot("rename fails");
  try {
    const first = await turn(bot, "direct");
    writeFileSync(at("no-rename"), "");
    const second = await turn(bot, "direct");
    expect(second).toMatchObject(stopped);
    expect(second.pid).not.toBe(first.pid);
    expect(read("no-rename")).toBe("x");
    await interrupt(bot);
    await until(() => !folders().length, "every guard folder to go");
  } finally { rmSync(at("no-rename"), { force: true }); await interrupt(bot); }
}, 60_000);
