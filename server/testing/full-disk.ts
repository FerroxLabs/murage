// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A real server on a really full small disk, for the disk-full-* tests: `/strict` is a small filesystem of its own (`--tmpfs /strict:exec`).
// Nothing about the disk is simulated. The stand-in engine can wait at its start until the test has filled the disk.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { TERMS_VERSION } from "../../shared/terms.ts";
import { expect } from "vitest";
import { safeWipeSync } from "./safe-wipe.mjs";
import { waitForExit } from "./cleanup.ts";
import { openSse } from "./sse.ts";
import { freePortBlock } from "./ports.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), ".."), STRICT = "/strict";
export const smallDisk = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === STRICT); } catch { return false; } })();
export const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function until<T>(read: () => Promise<T> | T, ms: number, what: string): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) { let value: T | undefined; try { value = await read(); } catch { /* not yet */ } if (value) return value as NonNullable<T>; if (Date.now() > end) throw new Error(`waited ${ms} ms: ${what}`); await settle(200); }
}
export interface Row { id: string; role: string; kind: string; text?: string; tool?: { name?: string; ok?: boolean } }
export interface Bot { id: string; threadId: string; busy?: boolean; tasks?: Array<{ threadId: string }> }

export class FullDiskHome {
  child: ChildProcess | undefined; log = ""; private n = 0; private base = ""; private port = 0; private headers: Record<string, string> = {}; private secret = randomBytes(32).toString("hex");
  readonly root = join(STRICT, "home-under-test"); readonly data = join(this.root, "home", ".murage"); private cli = join(this.root, "cli.sh");
  private fills = [join(STRICT, "fill-a"), join(STRICT, "fill-b")]; private out = join(tmpdir(), "full-disk-out"); readonly turnLog = join(this.out, "turns.jsonl");
  /** While `gate` exists an engine waits at its start, while `check` exists in its version check, which comes first; each one waiting adds a line to `waiting`. */
  private gate = join(this.out, "gate"); private check = join(this.out, "check");
  /** While it exists an engine ends as soon as it starts, so that a hundred chats do not mean a hundred engines. */
  private quit = join(this.out, "quit"); private waiting = join(this.out, "waiting");
  /** A turn whose prompt holds HOLD waits in the middle of its reply until `replyGate` exists. */
  readonly HOLD = "__hold_this_turn__"; private replyGate = join(this.out, "reply"); private held = join(this.out, "held");

  async start(scenario?: string): Promise<void> {
    safeWipeSync(this.root, { within: STRICT, noLinks: true }); safeWipeSync(this.out, { noLinks: true });
    mkdirSync(this.out, { recursive: true }); mkdirSync(this.data, { recursive: true });
    this.program();
    this.port = await freePortBlock([0, 1]); this.base = `http://127.0.0.1:${this.port}`;
    writeFileSync(join(this.data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: { e: { driver: "claudeAgent", config: { cli: this.cli } } } }));
    await this.up(scenario);
  }
  /** A new program file each time, so the server asks for the version again. */
  private program(): void {
    writeFileSync(this.cli, `#!/bin/sh
# build ${++this.n}
hold() { if [ -e $1 ]; then echo x >> ${this.waiting}; while [ -e $1 ]; do sleep 0.2; done; fi; }
case "$1 $* " in "--version "*) hold ${this.check}; echo "2.1.295 (Claude Code)"; exit 0;; *--input-format*) [ -e ${this.quit} ] && exit 1; hold ${this.gate};; esac
exec ${process.execPath} --no-warnings --experimental-strip-types ${join(SERVER, "testing/fake-claude-cli.ts")} "$@"
`); chmodSync(this.cli, 0o755);
  }
  events() { return openSse(this.base + "/api/events", this.headers); }
  async up(scenario?: string): Promise<void> {
    this.headers = {};
    const child = this.child = spawn(process.execPath, ["--no-warnings", ...(scenario ? ["--import", join(SERVER, "testing/full-disk-room.mjs")] : []), join(SERVER, "index.ts")], { cwd: join(SERVER, ".."), stdio: scenario === "concurrent-io" ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"], env: {
      DISK_SCENARIO: scenario, PATH: process.env.PATH, HOME: join(this.root, "home"), TMPDIR: "/tmp", LANG: "C.UTF-8", MURAGE_PORT: String(this.port), MURAGE_WEBHOOK_PORT: String(this.port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_DEV_DESKTOP_SECRET: this.secret, MURAGE_ANNOUNCEMENTS_URL: "off", MURAGE_TERMS_ACCEPTED: String(TERMS_VERSION), FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP_LOG: this.turnLog,
      FAKE_CLAUDE_HOLD_MARKER: this.HOLD, FAKE_CLAUDE_HOLD_GATE: this.replyGate, FAKE_CLAUDE_HOLD_SEEN: this.held } });
    child.stdout!.on("data", chunk => { this.log += chunk; }); child.stderr!.on("data", chunk => { this.log += chunk; });
    await until(async () => { if (child.exitCode !== null) throw new Error("exited"); return (await this.call("GET", "/api/health")).status === 200; }, 90_000, "the server answers");
    this.headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": this.secret };
    await settle(2_000);
  }
  async kill(): Promise<void> { if (this.child && this.child.exitCode === null) await waitForExit(this.child, { signal: "SIGKILL" }); }
  async close(): Promise<void> { this.room(); this.releaseStarts(); await this.kill(); this.child = undefined; safeWipeSync(this.root, { within: STRICT, noLinks: true }); }
  async call(method: string, path: string, body?: unknown, headers = this.headers): Promise<{ status: number; body: any }> {
    const response = await fetch(`${this.base}${path}`, { method, headers: { "content-type": "application/json", connection: "close", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }
  private dd = (file: string, bs: string) => new Promise(resolve => spawn("dd", ["if=/dev/zero", `of=${file}`, `bs=${bs}`], { stdio: "ignore" }).on("exit", resolve));
  async fill(): Promise<void> { await this.dd(this.fills[0]!, "1M"); await this.dd(this.fills[1]!, "512"); if (statfsSync(STRICT).bavail > 0) await this.dd(join(STRICT, "fill-c"), "512"); expect(statfsSync(STRICT).bavail, "setup: no free blocks").toBe(0); }
  /** All but 150 MB, well above the server's own floor, so that the last step of fill() takes a moment only. */
  async nearlyFill(): Promise<void> { const disk = statfsSync(STRICT), blocks = Math.floor((disk.bavail * disk.bsize) / 1048576) - 150; if (blocks > 0) await new Promise(resolve => spawn("dd", ["if=/dev/zero", `of=${join(STRICT, "fill-p")}`, "bs=1M", `count=${blocks}`], { stdio: "ignore" }).on("exit", resolve)); }
  room(): void { for (const file of [...this.fills, join(STRICT, "fill-c"), join(STRICT, "fill-p")]) rmSync(file, { force: true }); }
  holdStarts(): void { rmSync(this.waiting, { force: true }); writeFileSync(this.gate, "wait"); }
  holdChecks(): void { rmSync(this.waiting, { force: true }); writeFileSync(this.check, "wait"); this.program(); }
  enginesQuit(on: boolean): void { if (on) writeFileSync(this.quit, "quit"); else rmSync(this.quit, { force: true }); }
  releaseStarts(): void { rmSync(this.gate, { force: true }); rmSync(this.check, { force: true }); }
  waitingEngines(): number { return existsSync(this.waiting) ? readFileSync(this.waiting, "utf8").split("\n").filter(Boolean).length : 0; }
  heldReplies(): number { return existsSync(this.held) ? readFileSync(this.held, "utf8").split("\n").filter(Boolean).length : 0; }
  releaseReplies(): void { writeFileSync(this.replyGate, "open"); }
  async newBot(name: string): Promise<Bot> {
    const listed = (await this.call("GET", "/api/instances")).body.instances.find((i: { instanceId: string }) => i.instanceId === "e");
    const made = await this.call("POST", "/api/bots", { name, modelSelection: { instanceId: "e", model: listed?.models?.default || listed?.models?.options?.[0]?.id || "fixture-model" } });
    if (made.status >= 300) throw new Error(`setup: ${JSON.stringify(made.body)}`);
    await this.call("PATCH", `/api/bots/${made.body.bot.id}`, { settingsScope: "defaults", computer: "off", browser: false });
    return made.body.bot;
  }
  send(chat: { id: string; threadId: string }, text: string, kind = "bots") { return this.call("POST", `/api/${kind}/${chat.id}/messages`, { threadId: chat.threadId, text, sendId: `disk-${randomBytes(12).toString("hex")}` }); }
  async lines(threadId: string): Promise<string[]> { return ((await this.call("GET", `/api/threads/${threadId}/messages?limit=80`)).body.messages as Row[] ?? []).map(row => row.text || row.tool?.name || row.kind); }
  turns(): Array<{ botId: string; threadId: string; prompt: string; credFile?: { content?: Record<string, Record<string, string>> } }> {
    return !existsSync(this.turnLog) ? [] : readFileSync(this.turnLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(turn => typeof turn.prompt === "string");
  }
  /** How often an engine was started for `text`: the newest of the known messages in its prompt (older ones may stand there as history). */
  turnsFor(text: string, known: string[]): number {
    return this.turns().filter(({ prompt }) => { const found = known.map(words => [prompt.lastIndexOf(words), words] as const).sort((a, b) => b[0] - a[0])[0]!; return found[0] >= 0 && found[1] === text; }).length;
  }
  rows(sql: string, ...args: string[]): Array<Record<string, any>> { const db = new DatabaseSync(join(this.data, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); } }
}
