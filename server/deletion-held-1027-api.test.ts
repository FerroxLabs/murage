// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An older data folder whose memory update did not finish at this start (memory set aside, memory/open-set-aside.ts): every deletion of a
// chat, a room's conversation, a room or a bot is refused at its start, from the desktop, the paired phone and a Cloud home. Nothing at all
// has changed, and the answer says why. Once the folder updates, the same deletions work.
// Real here: the server, its routes and the folder (taken to memory format 13 by the release's own step back). The Cloud row replaces only
// the root launcher (sudo is not in the test container) by a script that writes down what it was asked.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DELETION_HELD_CODE, DELETION_HELD_MESSAGE } from "../shared/deletion-held.ts";
import { deletionErrorSentence } from "../src/lib/deletion-notes.ts";
import { stepPurpose } from "./cloud-request-auth.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { fuigoMemoryAliasFor, fuigoRoutedHomeFor } from "./drivers/acp/fuigo-memory-permission.ts";
import { ensureRecallViewSchema } from "./memory/recall-view-schema.ts";
import { downgradeMemorySchema } from "./memory/schema.ts";

type Headers = Record<string, string>;
type Ask = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const HELD = { status: 409, body: { error: DELETION_HELD_MESSAGE, code: DELETION_HELD_CODE } };
const DOOR = "c".repeat(64), CLOUD = "https://home.example.test";
let fixture: VerificationServer | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

function ask(method: string, path: string, body: unknown, headers: Headers) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const sent = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture!.info.url + path, { method, headers: { "content-type": "application/json", ...headers, ...(sent ? { "content-length": String(Buffer.byteLength(sent)) } : {}) } }, res => {
      const parts: Buffer[] = [];
      res.on("data", part => parts.push(part));
      res.on("end", () => { const text = Buffer.concat(parts).toString(); let parsed: unknown = null; try { parsed = JSON.parse(text); } catch { /* no JSON */ } resolve({ status: res.statusCode!, body: parsed }); });
    });
    req.on("error", reject); req.end(sent);
  });
}
const withDb = <T>(use: (db: DatabaseSync) => T, readOnly = false): T => {
  const db = new DatabaseSync(join(fixture!.info.dataDir, "messages.db"), { readOnly });
  try { db.exec("PRAGMA busy_timeout=5000"); return use(db); } finally { db.close(); }
};
/** The folder at the older format with a table its update does not know, so the update stops and memory is set aside at the next start. */
const makeOlder = () => withDb(db => { downgradeMemorySchema(db, 13); db.exec("CREATE TABLE memory_future_rows(id INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE)"); });
const updateCanFinish = () => withDb(db => db.exec("DROP TABLE memory_future_rows; PRAGMA wal_checkpoint(TRUNCATE)"));

/** Everything a deletion could touch: the lists, routines, calendar calls and webhooks as saved, the engine-side names, every row that is
 * not a start's own bookkeeping, the cleanup journal, and the names of the working folders. */
function everything() {
  const root = fixture!.info.dataDir;
  const files = ["pending-deletions.json", "bots.json", "groups.json", "routines.json", "calendar-calls.json", "webhooks.json", "native/fuigo-memory-aliases.json", "native/fuigo-routed-homes.json"]
    .map(name => [name, existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : null]);
  const folders = existsSync(join(root, "workspaces")) ? readdirSync(join(root, "workspaces"), { recursive: true }).map(String).sort() : [];
  const rows = withDb(db => ["messages", "thread_state", "owner_deleted_threads", "pending_delegations", "owner_sends", "room_requests", "room_shares", "flux_memory_tombstones"]
    .filter(name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
    .map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map(row => JSON.stringify(row))]), true);
  return { files, folders, rows };
}
/** A bot with three chats, a room with two conversations, and a routine, a calendar call, a webhook and a waiting hand-off of the bot. */
async function fill(api: Ask, extras = true) {
  const ok = async (method: string, path: string, body?: unknown) => { const answer = await api(method, path, body); expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body)}`).toBeLessThan(300); return answer.body; };
  const instances = (await ok("GET", "/api/instances")).instances as Array<{ instanceId: string; models: { options: Array<{ id: string }> } }>;
  const model = instances.find(item => item.instanceId === "verification")!.models.options[0]!.id;
  const make = async (name: string) => (await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  const chief = await make("Birch"), bot = await make("Alder");
  const plain = (await ok("POST", `/api/bots/${bot.id}/tasks`, { title: "Plain" })).task.threadId as string;
  const own = (await ok("POST", `/api/bots/${bot.id}/tasks`, { title: "Own level" })).task.threadId as string;
  const group = (await ok("POST", "/api/groups", { name: "Grove", memberIds: [bot.id, chief.id] })).group as { id: string; threadId: string };
  const second = (await ok("POST", `/api/groups/${group.id}/tasks`, {})).group.threadId as string;
  if (extras) {
    await ok("PATCH", `/api/groups/${group.id}/setup`, { action: "skip" });
    await ok("POST", "/api/routines", { name: "Tick", prompt: "Log the time", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 80_000_000 }, timeoutMinutes: 20, permissionMode: "ask" });
    await ok("POST", "/api/routines", { name: "Room goal", prompt: "Collect the notes", botId: bot.id, target: "room-goal", groupId: group.id, enabled: true, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 80_000_000 }, timeoutMinutes: 20, permissionMode: "ask" });
    await ok("POST", "/api/calendar-calls", { name: "Weekly", description: "", botIds: [bot.id], schedule: { type: "once", at: Date.now() + 80_000_000 }, durationMinutes: 30, attachments: [] });
    await ok("POST", "/api/webhooks", { name: "Inbound", prompt: "Read it", botId: bot.id });
  }
  return { bot, chief, plain, own, room: group.id, first: group.threadId, second };
}
type Made = Awaited<ReturnType<typeof fill>>;
/** Engine-side names and a waiting hand-off, written while the server is stopped. */
function addWaiting({ bot, chief, plain, own }: Made) {
  for (const thread of [bot.threadId, plain, own]) { fuigoMemoryAliasFor(thread, {}, fixture!.info.dataDir); fuigoRoutedHomeFor(thread, fixture!.info.dataDir); }
  withDb(db => db.prepare("INSERT INTO pending_delegations(id,source_thread_id,to_bot_id,from_bot_id,phase,retry_at,item,origin) VALUES('waiting-1',?,?,?,'parked',?,?,'owner')")
    .run(plain, chief.id, bot.id, Date.now() + 80_000_000, JSON.stringify({ id: "waiting-1", toBotId: chief.id, fromBotId: bot.id, message: "Read the draft" })));
}
const paths = ({ bot, plain, room, first }: Made) => [`/api/bots/${bot.id}/tasks/${plain}`, `/api/bots/${bot.id}/tasks/${bot.threadId}`, `/api/groups/${room}/tasks/${first}`, `/api/groups/${room}`, `/api/bots/${bot.id}`];
const memoryHold = async (api: Ask) => (await api("GET", "/api/health")).body.memoryIntegrity?.hold ?? null;

it("desktop and phone: every deletion of an older folder with memory set aside is refused, nothing changes, and it works once the folder updated", async () => {
  fixture = await launchVerificationServer({}, undefined, { env: { MURAGE_COMPANION_TOKEN: DOOR } });
  let desktopHeaders: Headers = {};
  const desktop: Ask = (method, path, body) => ask(method, path, body, desktopHeaders);
  const phone: Ask = (method, path, body) => ask(method, path, body, { "x-murage-companion": "1", "x-murage-companion-token": DOOR });
  const prove = async () => { const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }; desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
  await prove();
  const made = await fill(desktop);
  await fixture.stop(); makeOlder(); addWaiting(made); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBe("MEMORY_UNREADABLE_AT_OPEN");
  const before = everything();
  expect(before.files.filter(([, text]) => text === null).map(([name]) => name).filter(name => name !== "pending-deletions.json")).toEqual([]);
  for (const [surface, api] of [["desktop", desktop], ["phone", phone]] as const) for (const path of paths(made)) {
    const answer = await api("DELETE", path);
    // the phone deletes chats only: a whole room or bot answers it as ever, before the deletion's own route
    const wanted = surface === "phone" && !path.includes("/tasks/") ? { status: 403, body: { error: "This needs the Murage app on your computer." } } : HELD;
    expect.soft({ surface, path, ...answer }).toEqual({ surface, path, ...wanted });
    expect.soft({ surface, path, ...everything() }).toEqual({ surface, path, ...before });
  }
  await fixture.stop(); updateCanFinish(); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBeNull();
  for (const path of paths(made)) expect.soft({ path, status: (await desktop("DELETE", path)).status }).toEqual({ path, status: 200 });
  expect((await desktop("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id)).not.toContain(made.bot.id);
}, 240_000);

/** The page of the memory meta table is no page any more (a torn write), or its one row is gone: the folder no longer says its format. */
const damageMeta = (how: "torn" | "row gone", table = "memory_meta") => {
  const [root, size] = withDb(db => {
    if (how === "row gone") db.exec("DELETE FROM memory_meta");
    const at = [Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name=?").get(table)!.rootpage), Number(db.prepare("PRAGMA page_size").get()!.page_size)];
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); return at as [number, number];
  });
  if (how !== "torn") return;
  const fd = openSync(join(fixture!.info.dataDir, "messages.db"), "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (root - 1) * size); } finally { closeSync(fd); }
};
it.each([[15, "torn"], [14, "torn"], [13, "torn"], [13, "row gone"]] as const)("an older folder (format %i) that cannot say its format any more (%s): the same refusal, nothing changes", async (format, how) => {
  fixture = await launchVerificationServer({});
  let headers: Headers = {};
  const desktop: Ask = (method, path, body) => ask(method, path, body, headers);
  const prove = async () => { const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
  await prove();
  const made = await fill(desktop);
  await fixture.stop(); withDb(db => { downgradeMemorySchema(db, format); ensureRecallViewSchema(db, { purge: false }); }); damageMeta(how); addWaiting(made); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBe("MEMORY_UNREADABLE_AT_OPEN");
  const before = everything();
  for (const path of paths(made)) {
    expect.soft({ path, ...await desktop("DELETE", path) }).toEqual({ path, ...HELD });
    expect.soft({ path, ...everything() }).toEqual({ path, ...before });
  }
}, 240_000);

it.each(["torn", "row gone"] as const)("a folder of this version whose memory cannot say its format (%s): its chats, rooms and bots can still be deleted", async how => {
  fixture = await launchVerificationServer({});
  let headers: Headers = {};
  const desktop: Ask = (method, path, body) => ask(method, path, body, headers);
  const prove = async () => { const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
  await prove();
  const made = await fill(desktop);
  await fixture.stop(); damageMeta(how); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBe("MEMORY_UNREADABLE_AT_OPEN");
  for (const path of paths(made)) { const answer = await desktop("DELETE", path); expect.soft({ path, status: answer.status, error: answer.body?.error }).toEqual({ path, status: 200, error: undefined }); }
}, 240_000);

it.each(["sqlite_autoindex_memory_derivations_1", "memory_source_origins"])("nothing was ever set aside by the owner: a chat and a bot are deleted although a page only that place's clean-up reads (%s) is torn", async table => {
  fixture = await launchVerificationServer({});
  let headers: Headers = {};
  const desktop: Ask = (method, path, body) => ask(method, path, body, headers);
  const prove = async () => { const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
  await prove();
  const made = await fill(desktop, false);
  await fixture.stop(); damageMeta("row gone"); damageMeta("torn", table); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBe("MEMORY_UNREADABLE_AT_OPEN");
  for (const path of [`/api/bots/${made.bot.id}/tasks/${made.plain}`, `/api/bots/${made.bot.id}`]) {
    const answer = await desktop("DELETE", path);
    expect.soft({ path, status: answer.status, error: answer.body?.error }).toEqual({ path, status: 200, error: undefined });
  }
  expect((await desktop("GET", "/api/bots?messages=0")).body.bots.map((bot: { id: string }) => bot.id)).not.toContain(made.bot.id);
}, 240_000);

/** 1500 memory sources of the bot's first chat, its second and the room's first conversation, in turns, so that every page of the table holds
 * some of each; then the folder goes back to format 13 and the middle page of the table is torn. */
function tearSources({ bot, plain, first }: Made) {
  const [page, size] = withDb(db => {
    db.prepare("INSERT INTO memory_scopes VALUES('fixture-scope','bot',?,'[]',0)").run(bot.id);
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,'fixture-scope',?,?,NULL,1,?,'message','owner','ok',NULL,'active')");
    db.exec("BEGIN");
    for (let n = 0; n < 1500; n++) source.run(`fixture-src-${String(n).padStart(6, "0")}`, [bot.threadId, plain, first][n % 3]!, `m-${n}`, `h-${n}`);
    db.exec("COMMIT"); downgradeMemorySchema(db, 13); ensureRecallViewSchema(db, { purge: false }); db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const leaves = db.prepare("SELECT pageno FROM dbstat WHERE name='memory_sources' AND pagetype='leaf' ORDER BY path").all();
    expect(leaves.length, "setup: the table has many pages").toBeGreaterThan(4);
    return [Number(leaves[Math.floor(leaves.length / 2)]!.pageno), Number(db.prepare("PRAGMA page_size").get()!.page_size)] as [number, number];
  });
  const fd = openSync(join(fixture!.info.dataDir, "messages.db"), "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size); } finally { closeSync(fd); }
}
it("a folder whose update went through but whose memory sources have a torn page: a chat, room or bot that rests on that page is refused before anything changes, any other is deleted", async () => {
  fixture = await launchVerificationServer({});
  let headers: Headers = {};
  const desktop: Ask = (method, path, body) => ask(method, path, body, headers);
  const prove = async () => { const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
  await prove();
  const made = await fill(desktop);
  await fixture.stop(); tearSources(made); addWaiting(made); await fixture.restart(); await prove();
  expect(await memoryHold(desktop)).toBe("MEMORY_UNREADABLE_AT_OPEN");
  expect(withDb(db => Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()!.v), true), "setup: the update itself went through").toBeGreaterThan(13);
  const memory = () => withDb(db => ["memory_deny", "memory_deny_point", "memory_deny_range", "memory_revoke_jobs"].map(name => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row))]), true);
  const before = everything(), memoryBefore = memory();
  for (const path of paths(made)) {
    expect.soft({ path, ...await desktop("DELETE", path) }).toEqual({ path, ...HELD });
    expect.soft({ path, ...everything() }).toEqual({ path, ...before });
    expect.soft({ path, memory: memory() }).toEqual({ path, memory: memoryBefore });
  }
  // what no torn page holds anything of still goes
  for (const path of [`/api/bots/${made.bot.id}/tasks/${made.own}`, `/api/groups/${made.room}/tasks/${made.second}`]) {
    const answer = await desktop("DELETE", path);
    expect.soft({ path, status: answer.status, error: answer.body?.error }).toEqual({ path, status: 200, error: undefined });
  }
}, 240_000);

it("Cloud home: the same refusal, and the launcher is never asked to release the bot", async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: CLOUD, bootstrapSecret: "fixture-held-cloud-bootstrap-32-characters" },
    instrumentationSource: `
      process.env.NODE_ENV = "test";
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
      const { writeFileSync } = await import("node:fs"); const { join } = await import("node:path"); const { registerHooks } = await import("node:module");
      const control = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(CLOUD)});
      const root = process.env.MURAGE_DATA_DIR, launcher = join(root, "fixture-launcher.mjs");
      writeFileSync(launcher, [
        'import { appendFileSync, readFileSync } from "node:fs"; import { join } from "node:path";',
        'const request = JSON.parse(readFileSync(3, "utf8"));',
        'if (request.mode === "bot-state-query") process.stdout.write(JSON.stringify({ tombstoned: false, engines: { claudeAgent: { mode: "apikey", signedIn: true, expiresAt: null, source: "home" } } }));',
        'appendFileSync(join(process.argv[2], "fixture-launcher.log"), request.mode + "\\\\n");',
      ].join("\\n"));
      registerHooks({ load(url, context, next) {
        const loaded = next(url, context), source = String(loaded.source);
        if (url.endsWith("/cloud-home/bot-state.ts")) {
          const sudo = 'spawn("/usr/bin/sudo", ["-n", "-C", "4", "--", TURN_LAUNCHER]';
          if (source.split(sudo).length !== 2) throw new Error("Cloud launcher seam moved");
          return { ...loaded, source: source.replace(sudo, "spawn(process.execPath, [" + JSON.stringify(launcher) + ", " + JSON.stringify(root) + "]") };
        }
        if (!["/drivers/claude.ts", "/drivers/cli-mount-relay.ts", "/cloud-home/turn-process.ts", "/server/procs.ts"].some(path => url.endsWith(path))) return loaded;
        return { ...loaded, source: source.replaceAll("process.env.MURAGE_CLOUD_ROLE", '"fixture"') };
      } });
    `,
  });
  const device = randomUUID(), key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), now = Date.now();
  const pem = key.publicKey.export({ type: "spki", format: "pem" }).toString();
  const bearer = withDb(db => {
    const sessions = new CloudSessions(db, undefined, CLOUD);
    db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
    db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)").run(device, "fixture-owner", "owner-desktop", pem, pem, now, now);
    return sessions.issue(device).accessToken;
  });
  /** The owner's own device: a deletion carries its step-up. */
  const owner: Ask = (method, path, body) => {
    const headers: Headers = { host: "home.example.test", origin: CLOUD, authorization: `Bearer ${bearer}` };
    if (method !== "DELETE") return ask(method, path, body, headers);
    const purpose = stepPurpose("DELETE", path, {}), at = Date.now();
    const { environmentId, challenge } = withDb(db => { const sessions = new CloudSessions(db, undefined, CLOUD); return { environmentId: sessions.environmentId, challenge: sessions.challenge(device, purpose) }; });
    const signature = sign("sha256", Buffer.from(`murage:${environmentId}:${device}:${purpose}:${challenge}:${at}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return ask(method, path, {}, { ...headers, "x-murage-step-up": Buffer.from(JSON.stringify({ challenge, at, signature })).toString("base64url") });
  };
  const launcherAsked = () => { const log = join(fixture!.info.dataDir, "fixture-launcher.log"); return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(mode => mode === "bot-state-release").length : 0; };
  const made = await fill(owner, false);
  await fixture.stop(); makeOlder(); addWaiting(made); await fixture.restart();
  expect((await owner("GET", "/api/memory/status")).body).toMatchObject({ capture: "off", recall: "off" });
  const before = everything();
  for (const path of paths(made)) {
    expect.soft({ path, ...await owner("DELETE", path) }).toEqual({ path, ...HELD });
    expect.soft({ path, ...everything() }).toEqual({ path, ...before });
  }
  expect(launcherAsked()).toBe(0);
  await fixture.stop(); updateCanFinish(); await fixture.restart();
  expect((await owner("DELETE", `/api/bots/${made.bot.id}`)).status).toBe(200);
  expect(launcherAsked()).toBe(1);
}, 240_000);

it("the app says why such a deletion was refused, never that the chat is still working", () => {
  const refusal = Object.assign(new Error(DELETION_HELD_MESSAGE), { status: 409, body: HELD.body });
  expect(deletionErrorSentence(refusal)).toBe(DELETION_HELD_MESSAGE);
  expect(DELETION_HELD_MESSAGE).toMatch(/memory.*Nothing was changed/);
  // the damage may stay: no promise that a new start helps (Astra, 1.0.27)
  expect(DELETION_HELD_MESSAGE).not.toMatch(/open it again|reopen|restart|try once more|yet/i);
  expect(deletionErrorSentence({ status: 409, body: { error: "this task is running" } })).toBe("This conversation is still working. Stop it first, then delete it.");
});
