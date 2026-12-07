// SPDX-License-Identifier: AGPL-3.0-or-later
// Boot tolerance (docs/designs/boot-tolerance/ACCEPTANCE.md), rows on a real small filesystem (`--tmpfs /strict`, it-remote IT_DOCKER_EXTRA).
// A2 core: a start below START_FLOOR_BYTES (but above the worker's 64 MiB floor, so only the start check can make it read-only) serves reads and refuses
// every write at the request edge with the owner's words, and stays up.
// Runs only where /strict is a real mount; elsewhere it is skipped because there is no small filesystem to fill.
// HEADLESS ONLY: throwaway HOME under /strict and a probed port.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cloudHomeCopy } from "./cloud-home/copy.ts";
import { routeActDigest } from "./cloud-request-auth.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const STRICT = "/strict";
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const MiB = 1024 * 1024;
const OWNER_COPY = "Your disk is almost full. Chats are read-only. Free some space, then restart Murage.";
// q1025-cloudcopy (MAIN-RULING 2026-12-06T17:52:12Z (1)): a Cloud home cannot be restarted by hand, so its lines name Fix it on the Murage Cloud page
const CLOUD_OWNER_COPY = "Your disk is almost full. Chats are read-only. Free some space, then press Fix it on your Murage Cloud page.";
const RESTORE_WAITING = { desktop: "A restore is waiting to finish. Free some space, then restart Murage.", cloud: "A restore is waiting to finish. Free some space, then press Fix it on your Murage Cloud page." };
const CLOUD_ORIGIN = "https://home.example.test";
const BOOTSTRAP_SECRET = "f".repeat(64); // the fixture control plane's, handed over on fd 3
/** The fixture control plane's signing key (its pinned public half is the home's control binding): the same across starts, as a real control plane's. */
const CONTROL_KEY = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const onStrictMount = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === STRICT); } catch { return false; } })();
const free = () => { const s = statfsSync(STRICT); return s.bavail * s.bsize; };

interface Run { child: ChildProcess; out: () => string; exited: () => number | null | undefined }
/** `cloud`: start as a Murage Cloud home (MURAGE_CLOUD_ROLE=home), with the control plane's verification fixture and its bootstrap secret on fd 3, as the
 * Cloud launcher does (memory-proof-reclaim-restart.e2e.test.ts). */
function start(home: string, port: number, cloud = false): Run {
  let output = "", code: number | null | undefined;
  const preload = join(home, "cloud-control.mjs");
  if (cloud) {
    const control = pathToFileURL(join(SERVER_DIR, "cloud-home/control-state-verification.fixture.mjs")).href;
    const signingKey = CONTROL_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    writeFileSync(preload, `import { isMainThread } from "node:worker_threads"; if (isMainThread) { const { installVerificationControl } = await import(${JSON.stringify(control)}); installVerificationControl(${JSON.stringify(CLOUD_ORIGIN)}, ${JSON.stringify(signingKey)}); }`);
  }
  const data = join(home, ".murage");
  const child = spawn(process.execPath, [...(cloud ? ["--import", pathToFileURL(preload).href] : []), join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      ...(cloud ? { MURAGE_DATA_DIR: data, MURAGE_CLOUD_ROLE: "home", MURAGE_PUBLIC_ORIGIN: CLOUD_ORIGIN, MURAGE_CLOUD_SECRETS_FD: "3", MURAGE_TRUSTED_PROXY: `unix:${join(home, "proxy.sock")}` } : {}) },
    stdio: cloud ? ["ignore", "pipe", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  if (cloud) (child.stdio[3] as import("node:stream").Writable).on("error", () => {}).end(JSON.stringify({ version: 1, bootstrapSecret: BOOTSTRAP_SECRET, credentials: {} }));
  child.stdout!.on("data", chunk => (output += chunk));
  child.stderr!.on("data", chunk => (output += chunk));
  child.on("exit", c => { code = c; });
  return { child, out: () => output, exited: () => code };
}
async function healthOk(port: number, run: Run): Promise<boolean> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (run.exited() !== undefined) return false;
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* not up yet */ }
    await sleep(50);
  }
  return false;
}
function fillTo(file: string, targetFree: number): void {
  const fd = openSync(file, "a"); const buf = Buffer.alloc(MiB, 1);
  try { while (free() - targetFree > 0) writeSync(fd, buf, 0, Math.min(MiB, free() - targetFree)); } finally { closeSync(fd); }
}

interface Fixture { home: string; data: string; port: number; bots: string[] }
const api = (port: number, path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, init);
async function desktopHeaders(port: number): Promise<Record<string, string>> {
  const secret = (await (await api(port, "/api/desktop-secret")).json()) as { secret: string };
  return { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
}
/** The snapshot of ACCEPTANCE.md: every table's rows hashed in key order, the data dir inventory (no -wal/-shm) and the hash of every file's bytes (MAIN
 * 2026-11-17 Q2: no exclusion list; only SQLite's own -wal/-shm are left out, their content compared through every table's rows). */
function snapshot(data: string): string {
  const parts: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || /-(wal|shm)$/.test(entry.name)) continue;
      parts.push(`${full.slice(data.length)}:${statSync(full).size}`);
      parts.push(`sha:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(data);
  for (const entry of readdirSync(data).filter(name => /\.(db|sqlite)$/.test(name)).sort()) {
    const db = new DatabaseSync(join(data, entry), { readOnly: true });
    try {
      for (const { name } of db.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name").all() as Array<{ name: string }>) {
        const keys = (db.prepare(`pragma table_info("${name}")`).all() as Array<{ name: string; pk: number }>).filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => `"${c.name}"`);
        const hash = createHash("sha256");
        const rows = db.prepare(`select * from "${name}" order by ${keys.length ? keys.join(",") : "rowid"}`); rows.setReadBigInts(true);
        for (const row of rows.iterate()) hash.update(JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
        parts.push(`${entry}:${name}:${hash.digest("hex")}`);
      }
    } finally { db.close(); }
  }
  return parts.join("\n");
}

/** A browser owner record saved under the old desktop owner id (the constructor would migrate and rewrite it) and a failed-close record (recovery would rewrite it). */
const legacyOwner = createHash("sha256").update("original-installation:desktop").digest("hex").slice(0, 32);
const browserFixture = JSON.stringify([["fixture-migrated", { generation: 1, held: false, owner: legacyOwner }], ["fixture-failed-close", { generation: 2, held: true, owner: null, closeFailed: true }]]);

describe.skipIf(!onStrictMount)("boot tolerance on a real small filesystem", () => {
  const runs: Run[] = [];
  // each case starts from an empty small filesystem: a finished case's server and ballast would otherwise eat the next case's space
  const clean = async () => {
    for (const run of runs.splice(0)) if (run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    for (const leg of ["a2", "d1", "d3", "d4", "c1", "c2", "c3", "cl-restore", "cl-resume"]) rmSync(join(STRICT, leg), { recursive: true, force: true });
  };
  afterEach(clean);
  afterAll(clean);

  it("A2 core: a read-only start serves reads and refuses every write with the owner's words", { timeout: 600_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_911, 200);
    rmSync(join(STRICT, "a2"), { recursive: true, force: true });
    const home = join(STRICT, "a2", "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    chmodSync(FAKE_CLAUDE, 0o755);
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy" }, config: { cli: FAKE_CLAUDE } } } }));
    const get = async (path: string) => { const res = await api(port, path, { headers: await desktopHeaders(port) }); expect(res.status, path).toBe(200); return (await res.json()) as any; };
    type Bot = { id: string; name: string; threadId: string };
    // `tasksEpoch` and `threadVersion` are cache tokens a process mints for itself at its start; every other field of the list is compared
    const stable = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, v) => (key === "tasksEpoch" || key === "threadVersion" ? undefined : v)));
    const threadList = async () => stable((await get("/api/bots?messages=0")).bots) as Bot[];
    const body = async (threadId: string) => (await get(`/api/threads/${threadId}/messages?limit=100`)).messages as Array<{ id: string; role: string; kind: string; text?: string }>;
    const runsOf = async (routineId: string) => ((await get("/api/routines")).runs ?? []).filter((run: { routineId: string }) => run.routineId === routineId);

    // Fixture, first start: five conversations, each with a real turn (a 2 KiB owner message and the engine's answer).
    const first = start(home, port); runs.push(first);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    let headers = await desktopHeaders(port);
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const bots: Bot[] = [];
    for (const name of ["Fixture One", "Fixture Two", "Fixture Three", "Fixture Four", "Fixture Five"]) {
      const created = await api(port, "/api/bots", { method: "POST", headers, body: JSON.stringify({ name, modelSelection, requireAvailableModel: true }) });
      expect(created.status, await created.clone().text()).toBe(201);
      const bot = ((await created.json()) as { bot: Bot }).bot; bots.push(bot);
      expect((await api(port, `/api/bots/${bot.id}`, { method: "PATCH", headers, body: JSON.stringify({ modelSelection, computer: "off" }) })).status).toBe(200);
      const sent = await api(port, `/api/bots/${bot.id}/messages`, { method: "POST", headers, body: JSON.stringify({ threadId: bot.threadId, text: `${name} asks. ${"x".repeat(2048)}` }) });
      expect(sent.status, await sent.clone().text()).toBe(202);
    }
    for (const bot of bots) {
      let seen = "";
      await until(async () => {
        const task = (((await get(`/api/bots/${bot.id}`)).bot?.tasks ?? []) as Array<{ threadId: string; busy?: boolean }>).find(t => t.threadId === bot.threadId);
        const messages = await body(bot.threadId);
        seen = `busy=${String(task?.busy)} messages=${JSON.stringify(messages).slice(0, 1500)} server=${first.out().slice(-1500)}`;
        return (task?.busy ?? false) === false && messages.findIndex(message => message.role === "user") >= 0 && messages.slice(messages.findIndex(message => message.role === "user") + 1).some(message => message.role === "bot" && message.kind === "text");
      }, () => `${bot.name}: the turn finished (${seen})`, 60_000);
    }
    await waitForExit(first.child, { signal: "SIGTERM" });

    // Between starts: the history's bulk (400 conversations, a 2 KiB message each).
    const seed = new DatabaseSync(join(data, "messages.db"));
    seed.exec(`INSERT INTO messages(thread_id,id,at,role,kind,text,json)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400)
      SELECT printf('thread-bulk-%04d', i), printf('msg-bulk-%04d', i), i, 'user', 'text', printf('%.*c', 2048, 'y'), json_object('turnId', printf('turn-bulk-%04d', i)) FROM n`);
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seed.close();

    // Second normal start: a routine that falls due while the server is down, then the capture every later read is compared with.
    const second = start(home, port); runs.push(second);
    expect(await healthOk(port, second), second.out().slice(-4000)).toBe(true);
    headers = await desktopHeaders(port);
    const dueAt = Date.now() + 15_000;
    const routine = await api(port, "/api/routines", { method: "POST", headers, body: JSON.stringify({ name: "Fixture routine", botId: bots[0]!.id, prompt: "Write the fixture brief.", enabled: true, schedule: { type: "once", at: dueAt } }) });
    expect(routine.status, await routine.clone().text()).toBe(201);
    const routineId = ((await routine.json()) as { routine: { id: string } }).routine.id;
    const listBefore = await threadList();
    const bodiesBefore = await Promise.all(bots.map(bot => body(bot.threadId)));
    expect(listBefore.map(bot => bot.name)).toEqual(expect.arrayContaining(bots.map(bot => bot.name)));
    for (const messages of bodiesBefore) {
      expect(messages.map(message => message.role)).toEqual(expect.arrayContaining(["user", "bot"]));
      expect(JSON.stringify(messages).length).toBeGreaterThan(2048);
    }
    expect(await runsOf(routineId), "the routine has not run before the stop").toEqual([]);
    await waitForExit(second.child, { signal: "SIGTERM" });
    expect(Date.now(), "the fixture server stopped before the routine fell due").toBeLessThan(dueAt);
    // after the last normal start (which would rewrite them): the two browser records that a start's recovery rewrites
    writeFileSync(join(data, "browser-control.json"), browserFixture);
    const snapBefore = snapshot(data);
    while (Date.now() < dueAt + 1_000) await sleep(250);

    // 100 MiB free: below START_FLOOR_BYTES (128 MiB), above the worker's 64 MiB floor
    fillTo(join(STRICT, "a2", "ballast"), 100 * MiB);
    const run = start(home, port); runs.push(run);
    expect(await healthOk(port, run), run.out().slice(-6000)).toBe(true);
    headers = await desktopHeaders(port);
    expect((await (await api(port, "/api/health")).json() as { diskLow?: { mode?: string } }).diskLow?.mode).toBe("read-only");
    // nothing was written between the end of the open and listen; the recoveries that would have written are named as held back
    // (soft: a start that still writes fails here and the rest of the case still reports what else holds)
    expect.soft(run.out().split("\n").filter(line => line.startsWith("[startup] writes since open="))).toEqual(["[startup] writes since open=0"]);
    await until(async () => /\[startup\] read-only start: held back=.*\n/.test(run.out()), "the held-back line is printed after the first health answer");
    const skipped = /\[startup\] read-only start: held back=(.*)\n/.exec(run.out())?.[1]?.split(",") ?? [];
    expect(skipped).toEqual(expect.arrayContaining(["browser.recoverClosedEntries", "routines.start"]));
    // reads: the thread list and the five thread bodies are the pre-stop capture
    expect(await threadList()).toEqual(listBefore);
    for (const [index, bot] of bots.entries()) expect(await body(bot.threadId), `${bot.name}: thread body`).toEqual(bodiesBefore[index]);

    const writes: Array<[string, string, unknown]> = [
      ["POST", "/api/bots", { name: "Refused" }],
      ["POST", `/api/bots/${bots[0]!.id}/messages`, { threadId: bots[0]!.threadId, text: "refused" }],
      ["PATCH", `/api/bots/${bots[0]!.id}`, { name: "Renamed" }],
      ["DELETE", `/api/bots/${bots[0]!.id}`, undefined],
    ];
    for (const [method, path, payload] of writes) {
      const res = await api(port, path, { method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      expect({ method, path, status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() })
        .toEqual({ method, path, status: 503, retryAfter: null, body: { error: OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } });
    }
    await sleep(35_000);
    expect(run.exited(), run.out().slice(-6000)).toBeUndefined();
    expect(run.out()).not.toMatch(/unhandledRejection/);
    expect((await api(port, "/api/health")).status).toBe(200);
    // the routine was due at the start and for the whole 35 s: no run, no turn
    expect(await runsOf(routineId), "the due routine did not run").toEqual([]);
    expect(await threadList()).toEqual(listBefore);
    for (const [index, bot] of bots.entries()) expect(await body(bot.threadId), `${bot.name}: thread body after 35 s`).toEqual(bodiesBefore[index]);
    // A2 and A2b: after the 35 s and every refused write, the database rows, the data dir inventory and every json file (the two browser records included) are as they were
    await waitForExit(run.child, { signal: "SIGTERM" });
    const snapAfter = snapshot(data);
    expect(snapAfter).toBe(snapBefore);
    expect(readFileSync(join(data, "browser-control.json"), "utf8")).toBe(browserFixture);
  });

  /** Fixture F: a normal start with ample space, two bots through the API, a clean stop. */
  async function fixtureF(leg: string): Promise<Fixture> {
    const port = await freePortBlock([0, 1], 19_911, 200);
    rmSync(join(STRICT, leg), { recursive: true, force: true });
    const home = join(STRICT, leg, "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = start(home, port); runs.push(first);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    const bots: string[] = [];
    for (const name of ["Fixture One", "Fixture Two"]) {
      const res = await api(port, "/api/bots", { method: "POST", headers, body: JSON.stringify({ name }) });
      expect(res.status, `${name}: ${await res.clone().text()}`).toBe(201);
      bots.push(((await res.json()) as { bot: { id: string } }).bot.id);
    }
    await waitForExit(first.child, { signal: "SIGTERM" });
    return { home, data, port, bots };
  }
  const health = async (port: number) => (await (await api(port, "/api/health")).json()) as { diskLow?: { mode: string } };
  const inbox = async (f: Fixture) => (await (await api(f.port, "/api/inbox?view=decisions", { headers: await desktopHeaders(f.port) })).json()) as { diskLow?: { mode: string } };
  async function until(check: () => Promise<boolean>, what: string | (() => string), ms = 30_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (await check()) return; await sleep(250); }
    throw new Error(`timed out: ${typeof what === "string" ? what : what()}`);
  }
  type Notice = { kind: string; notification: { kind: string; id: string; body: string } };
  /** Reads one owner event stream for `ms` and returns its disk-low notify frames. */
  async function diskNotices(f: Fixture, ms: number): Promise<Notice[]> {
    const controller = new AbortController();
    const res = await api(f.port, "/api/events", { headers: await desktopHeaders(f.port), signal: controller.signal });
    const reader = res.body!.getReader(); const decoder = new TextDecoder(); let text = "";
    const timer = setTimeout(() => controller.abort(), ms);
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); } } catch { /* aborted at the deadline */ } finally { clearTimeout(timer); }
    return text.split("\n").filter(line => line.startsWith("data: ")).map(line => { try { return JSON.parse(line.slice(6)) as Notice; } catch { return null; } })
      .filter((frame): frame is Notice => frame?.kind === "notify" && frame.notification?.id === "disk.read-only-start");
  }

  it("D1: the read-only state stays visible after space returns", { timeout: 300_000 }, async () => {
    const f = await fixtureF("d1");
    fillTo(join(STRICT, "d1", "ballast"), 100 * MiB);
    const run = start(f.home, f.port); runs.push(run);
    expect(await healthOk(f.port, run), run.out().slice(-6000)).toBe(true);
    expect((await health(f.port)).diskLow?.mode).toBe("read-only");
    expect((await inbox(f)).diskLow?.mode).toBe("read-only");
    rmSync(join(STRICT, "d1", "ballast"), { force: true });
    expect(free()).toBeGreaterThan(256 * MiB);
    await sleep(3000); // longer than a worker sample: a live floor would have cleared by now
    expect((await health(f.port)).diskLow?.mode).toBe("read-only");
    expect((await inbox(f)).diskLow?.mode).toBe("read-only");
    expect(run.exited()).toBeUndefined();
  });

  it("D3: one owner notice per process, nothing written", { timeout: 300_000 }, async () => {
    const f = await fixtureF("d3");
    const before = snapshot(f.data);
    fillTo(join(STRICT, "d3", "ballast"), 100 * MiB);
    const run = start(f.home, f.port); runs.push(run);
    expect(await healthOk(f.port, run), run.out().slice(-6000)).toBe(true);
    const first = await diskNotices(f, 2500);
    const second = await diskNotices(f, 2500);
    expect(first.map(frame => [frame.notification.kind, frame.notification.id, frame.notification.body])).toEqual([["disk-low", "disk.read-only-start", OWNER_COPY]]);
    expect(second).toEqual([]);
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(snapshot(f.data)).toBe(before);
  });

  it("D4: a runtime floor is shown and clears", { timeout: 300_000 }, async () => {
    const f = await fixtureF("d4");
    const run = start(f.home, f.port); runs.push(run);
    expect(await healthOk(f.port, run), run.out().slice(-6000)).toBe(true);
    const headers = await desktopHeaders(f.port);
    expect((await health(f.port)).diskLow).toBeUndefined();
    expect((await api(f.port, "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "Before Floor" }) })).status).toBe(201);
    fillTo(join(STRICT, "d4", "ballast"), 40 * MiB);
    await until(async () => (await health(f.port)).diskLow?.mode === "refusing", "health reports refusing");
    expect((await inbox(f)).diskLow?.mode).toBe("refusing");
    const refused = await api(f.port, "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "Refused By Floor" }) });
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { reason?: string }).reason).toBe("disk-floor");
    rmSync(join(STRICT, "d4", "ballast"), { force: true });
    await until(async () => (await health(f.port)).diskLow === undefined, "health clears");
    expect((await inbox(f)).diskLow).toBeUndefined();
    expect((await api(f.port, "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "After Floor" }) })).status).toBe(201);
    expect(run.exited()).toBeUndefined();
  });

  /** A normal first start that leaves a database behind, then a clean stop. */
  async function firstStart(leg: string, cloud: boolean): Promise<{ home: string; data: string; port: number }> {
    const port = await freePortBlock([0, 1], 19_911, 200);
    rmSync(join(STRICT, leg), { recursive: true, force: true });
    const home = join(STRICT, leg, "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = start(home, port, cloud); runs.push(first);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    await waitForExit(first.child, { signal: "SIGTERM" });
    return { home, data, port };
  }

  /** Pairs the fixture owner with a running Cloud home (the control plane's signed pairing, as memory-proof-reclaim-restart.e2e.test.ts) and returns
   * the owner's request headers; the access token outlives the process, so a later start answers the same headers. */
  async function cloudOwner(port: number): Promise<Record<string, string>> {
    const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => api(port, path, {
      method: body === undefined ? "GET" : "POST", headers: { host: new URL(CLOUD_ORIGIN).host, origin: CLOUD_ORIGIN, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const environment = (await (await request("/.well-known/murage/environment")).json()) as { environmentId: string };
    const key = generateKeyPairSync("ed25519"), factor = generateKeyPairSync("ed25519");
    const body = { account: "fixture-owner", scope: "owner-desktop", publicKey: key.publicKey.export({ type: "spki", format: "pem" }).toString(), assertionKey: factor.publicKey.export({ type: "spki", format: "pem" }).toString(), timestamp: Date.now() / 1000, nonce: randomUUID() };
    const minted = await request("/api/cloud/pairing", body, { "x-murage-signature": createHmac("sha256", BOOTSTRAP_SECRET).update(JSON.stringify(body)).digest("hex") });
    expect(minted.status, await minted.clone().text()).toBe(200);
    const { code } = (await minted.json()) as { code: string };
    const message = Buffer.from(`murage-pair:${environment.environmentId}:${code}:fixture-owner`);
    const redeemed = await request("/api/cloud/pair", { code, account: "fixture-owner", signature: sign(null, message, key.privateKey).toString("base64url"), assertionSignature: sign(null, message, factor.privateKey).toString("base64url") });
    expect(redeemed.status, await redeemed.clone().text()).toBe(200);
    const session = (await redeemed.json()) as { accessToken: string };
    return { host: new URL(CLOUD_ORIGIN).host, origin: CLOUD_ORIGIN, authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" };
  }

  // MAIN-RULING 2026-12-06T19:45:16Z (2) (closes ASTRA :17163): a full-disk Murage Cloud home starts read-only (its sign-in store writes nothing at
  // open), and its owner gets the one notice and every refused write in the Cloud words, through the production event stream and HTTP edge.
  it("CLOUD-1: a Cloud home's read-only start serves its owner and says Fix it on the Murage Cloud page in its notice and its refusals", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_911, 200);
    rmSync(join(STRICT, "c1"), { recursive: true, force: true });
    const home = join(STRICT, "c1", "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = start(home, port, true); runs.push(first);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const owner = await cloudOwner(port);
    const created = await api(port, "/api/bots", { method: "POST", headers: owner, body: JSON.stringify({ name: "Fixture One" }) });
    expect(created.status, await created.clone().text()).toBe(201);
    const bot = ((await created.json()) as { bot: { id: string; threadId: string } }).bot;
    await waitForExit(first.child, { signal: "SIGTERM" });
    // the owner's remembered browser (a door browser with its emailed-code factor) and its live session, as the door leaves them
    const browserId = randomUUID(), browserToken = randomUUID().replaceAll("-", ""), browserKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), browserConfirm = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const confirmPem = browserConfirm.publicKey.export({ type: "spki", format: "pem" }).toString(), sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const stored = new DatabaseSync(join(data, "messages.db"));
    try {
      stored.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)").run(browserId, "fixture-owner", "browser", browserKey.publicKey.export({ type: "spki", format: "pem" }).toString(), confirmPem, Date.now(), Date.now());
      stored.prepare("INSERT INTO cloud_browser_factors (device,payload,kind,issuedAt,expiresAt,keyHash) VALUES (?,?,?,?,?,?)").run(browserId, "{}", "remembered-owner", Date.now(), Date.now() + 86_400_000, sha(browserConfirm.publicKey.export({ type: "spki", format: "der" })));
      stored.prepare("INSERT INTO cloud_access VALUES (?,?,?)").run(sha(browserToken), browserId, Date.now() + 3_600_000);
    } finally { stored.close(); }
    const before = snapshot(data);

    fillTo(join(STRICT, "c1", "ballast"), 100 * MiB);
    const run = start(home, port, true); runs.push(run);
    // the home is up (before the fix it stopped at "Your Cloud could not start its sign-in service.")
    expect(await healthOk(port, run), run.out().slice(-6000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    // the one notice, on the owner's own event stream
    const controller = new AbortController();
    const res = await api(port, "/api/events", { headers: owner, signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader(); const decoder = new TextDecoder(); let text = "";
    const timer = setTimeout(() => controller.abort(), 2500);
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); } } catch { /* aborted at the deadline */ } finally { clearTimeout(timer); }
    const notices = text.split("\n").filter(line => line.startsWith("data: ")).map(line => { try { return JSON.parse(line.slice(6)) as Notice; } catch { return null; } })
      .filter((frame): frame is Notice => frame?.kind === "notify" && frame.notification?.id === "disk.read-only-start");
    expect(notices.map(frame => [frame.notification.kind, frame.notification.body])).toEqual([["disk-low", CLOUD_OWNER_COPY]]);
    // every write the owner tries is refused with the same words
    for (const [method, path, payload] of [["POST", "/api/bots", { name: "Refused" }], ["POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "refused" }]] as const) {
      const refused = await api(port, path, { method, headers: owner, body: JSON.stringify(payload) });
      expect({ path, status: refused.status, body: await refused.json() }).toEqual({ path, status: 503, body: { error: CLOUD_OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } });
    }
    // MAIN-RULING 2026-12-06T19:59:10Z: every sign-in step that has to write (the signed pairing, a code redeemed, the door's enter and state reads,
    // which sweep their lockouts first) is refused in the same words, never as a sign-in refusal, and the home stays up (checked below)
    const signIn = { host: new URL(CLOUD_ORIGIN).host, origin: CLOUD_ORIGIN, "content-type": "application/json" };
    const key = generateKeyPairSync("ed25519"), factor = generateKeyPairSync("ed25519");
    const pairing = JSON.stringify({ account: "fixture-owner", scope: "owner-desktop", publicKey: key.publicKey.export({ type: "spki", format: "pem" }).toString(), assertionKey: factor.publicKey.export({ type: "spki", format: "pem" }).toString(), timestamp: Date.now() / 1000, nonce: randomUUID() });
    const signInRows = [
      ["POST", "/api/cloud/pairing", { "x-murage-signature": createHmac("sha256", BOOTSTRAP_SECRET).update(pairing).digest("hex") }, pairing],
      ["POST", "/api/cloud/pair", {}, JSON.stringify({ code: "fixture-code", account: "fixture-owner", signature: "fixture", assertionSignature: "fixture" })],
      ["POST", "/api/cloud/enter", {}, JSON.stringify({ ticket: "fixture.ticket", device: { publicKey: "fixture", assertionKey: "fixture", proof: "fixture" } })],
      ["GET", "/api/cloud/door-state", {}, undefined],
      // a refusal that writes nothing (a pairing signed with the wrong secret) keeps its own answer
      ["POST", "/api/cloud/pairing", { "x-murage-signature": "0".repeat(64) }, pairing],
    ] as const;
    const signInAnswers = [];
    for (const [method, path, headers, payload] of signInRows) {
      const refused = await api(port, path, { method, headers: { ...signIn, ...headers }, ...(payload === undefined ? {} : { body: payload }) });
      signInAnswers.push({ path, status: refused.status, body: await refused.json() });
    }
    expect(signInAnswers).toEqual(signInRows.map(([, path], row) => row === signInRows.length - 1 ? { path, status: 403, body: { error: "Sign-in request refused" } }
      : { path, status: 503, body: { error: CLOUD_OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } }));
    // the owner code typed on the Murage Cloud page for one act (the control plane's signed proof): spending it is a write, refused in the same words,
    // never answered "owner code needed" again (MAIN-RULING 2026-12-06T19:59:10Z class, cloud-home/owner-code.ts)
    const actPath = `/api/cloud/devices/${browserId}/owner/revoke`;
    const payload = Buffer.from(JSON.stringify({ type: "murage-owner-act-v1", homeId: "fixture-home", generation: 1, account: "fixture-owner", deviceId: browserId, act: routeActDigest("POST", actPath, {}), nonce: randomUUID(), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 })).toString("base64url");
    const proof = Buffer.from(JSON.stringify({ algorithm: "ES256", payload, signature: sign("sha256", Buffer.from(payload), { key: CONTROL_KEY.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") })).toString("base64url");
    // a proof that does not verify writes nothing and keeps its own answer (enter the code)
    const unproven = await api(port, actPath, { method: "POST", headers: { ...signIn, cookie: `__Host-murage=${browserToken}`, "x-murage-owner-proof": Buffer.from(JSON.stringify({ algorithm: "ES256", payload, signature: "AAAA" })).toString("base64url") }, body: "{}" });
    const unprovenBody = (await unproven.json()) as { error: string; code: string };
    expect({ status: unproven.status, error: unprovenBody.error, code: unprovenBody.code }).toEqual({ status: 403, error: "One more step. Enter the code we email you.", code: "email_code" });
    const proven = await api(port, actPath, { method: "POST", headers: { ...signIn, cookie: `__Host-murage=${browserToken}`, "x-murage-owner-proof": proof }, body: "{}" });
    expect({ status: proven.status, body: await proven.json() }).toEqual({ status: 503, body: { error: CLOUD_OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } });
    // fail-closed: the home stays up, its lease is never restored (no work resumes, nothing is written: the data dir and every row are as they were)
    await sleep(5000);
    expect(run.exited(), run.out().slice(-6000)).toBeUndefined();
    expect(run.out()).not.toMatch(/unhandledRejection|attempt to write a readonly database/);
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(snapshot(data)).toBe(before);
  });

  // MAIN-RULING 2026-12-06T22:45:00Z (1) + 22:46:20Z (closes ASTRA :17302): a read-only Cloud home holds its execution lease in-process (no write), so
  // the gate stays closed for every B1b caller once the fixture control plane hands it authority: the restore that authority starts, and the control
  // plane's signed resume. Seen at the home's HTTP edge, which refuses agent calls with "paused" whenever the gate is closed (cloud-request-auth.ts).
  async function readOnlyCloudHome(leg: string): Promise<{ port: number; owner: Record<string, string>; run: Run }> {
    const port = await freePortBlock([0, 1], 19_911, 200);
    rmSync(join(STRICT, leg), { recursive: true, force: true });
    const home = join(STRICT, leg, "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = start(home, port, true); runs.push(first);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const owner = await cloudOwner(port);
    // the writable start is admitted (its lease restored and released), then dies without a clean stop: no lease row is left on disk, so only the
    // read-only start's own hold can keep its gate closed (a clean stop leaves the row, which would hold the gate with or without that hold).
    // Open = the probe passes the gate and the route behind it answers 409; no refusal at the edge before the gate answers 409 (cloud-request-auth.ts).
    await until(async () => (await gateAnswers(port, owner, 250))[0]?.status === 409, () => `the writable start opens its gate: ${first.out().slice(-3000)}`, 60_000);
    await waitForExit(first.child, { signal: "SIGKILL" });
    fillTo(join(STRICT, leg, "ballast"), 100 * MiB);
    const run = start(home, port, true); runs.push(run);
    expect(await healthOk(port, run), run.out().slice(-6000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    return { port, owner, run };
  }
  /** Every answer the home gives an agent call over `ms` (a path the server refuses no earlier than the Cloud edge): the fixture's authority arrives
   * within the first second, so an open gate shows up here. */
  async function gateAnswers(port: number, owner: Record<string, string>, ms: number): Promise<{ status: number; error: unknown }[]> {
    const answers = [];
    for (const until = Date.now() + ms; Date.now() < until; await sleep(250)) {
      const res = await api(port, "/api/internal/fixture-probe", { method: "POST", headers: owner, body: "{}" });
      answers.push({ status: res.status, error: ((await res.json().catch(() => ({}))) as { error?: unknown }).error });
    }
    return answers;
  }
  const PAUSED = { status: 403, error: cloudHomeCopy.homePaused };

  it("CLOUD-LEASE restore: a read-only Cloud home given authority keeps its execution gate closed", { timeout: 300_000 }, async () => {
    const { port, owner, run } = await readOnlyCloudHome("cl-restore");
    const answers = await gateAnswers(port, owner, 6000);
    expect(answers.filter(answer => answer.status !== PAUSED.status || answer.error !== PAUSED.error)).toEqual([]);
    expect(answers.length).toBeGreaterThan(5);
    expect(run.exited(), run.out().slice(-6000)).toBeUndefined();
    await waitForExit(run.child, { signal: "SIGTERM" });
  });

  it("CLOUD-LEASE resume: the control plane's signed resume does not open a read-only Cloud home", { timeout: 300_000 }, async () => {
    const { port, owner, run } = await readOnlyCloudHome("cl-resume");
    const body = JSON.stringify({ operation: "/api/cloud/account/resume", timestamp: Date.now() / 1000, nonce: randomUUID() });
    const resumed = await api(port, "/api/cloud/account/resume", { method: "POST", headers: { host: new URL(CLOUD_ORIGIN).host, origin: CLOUD_ORIGIN, "content-type": "application/json", "x-murage-signature": createHmac("sha256", BOOTSTRAP_SECRET).update(body).digest("hex") }, body });
    expect(resumed.status, await resumed.clone().text()).not.toBe(200);
    const answers = await gateAnswers(port, owner, 4000);
    expect(answers.filter(answer => answer.status !== PAUSED.status || answer.error !== PAUSED.error)).toEqual([]);
    expect(run.exited(), run.out().slice(-6000)).toBeUndefined();
    await waitForExit(run.child, { signal: "SIGTERM" });
  });

  // q1025-cloudcopy (MAIN-RULING 2026-12-06T17:52:12Z (1)): on a Cloud home the owner cannot restart Murage by hand, so the line a read-only start ends
  // with when a Cloud reset or undo is still waiting says to press Fix it on the Murage Cloud page; the desktop line is unchanged.
  for (const cloud of [false, true]) it(`CLOUD-RESTORE: a read-only start that finds a restore still waiting says what to do (${cloud ? "Cloud home" : "desktop"})`, { timeout: 300_000 }, async () => {
    const leg = cloud ? "c2" : "c3";
    const f = await firstStart(leg, cloud);
    const marked = new DatabaseSync(join(f.data, "messages.db"));
    try { marked.exec("CREATE TABLE restore_pending(marker)"); } finally { marked.close(); }
    fillTo(join(STRICT, leg, "ballast"), 100 * MiB);
    const run = start(f.home, f.port, cloud); runs.push(run);
    await until(async () => run.exited() !== undefined, () => `the start ends at the waiting restore: ${run.out().slice(-3000)}`, 60_000);
    // the error line node prints (not the source line it echoes above it)
    expect(/^Error: (A restore is waiting to finish\.[^\n]*)$/m.exec(run.out())?.[1], run.out().slice(-3000)).toBe(cloud ? RESTORE_WAITING.cloud : RESTORE_WAITING.desktop);
  });
});
