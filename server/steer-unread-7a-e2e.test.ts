// SPDX-License-Identifier: AGPL-3.0-or-later
// 7A-DF D2 W2-7, on the production path: a booted server, the real ClaudeDriver and the real POST /messages steer route.
// The steer's acknowledgement is held after the engine's checked write; the turn ends without reading it (steer.unread lands while the line
// is not yet written), then the acknowledgement is released and the route writes the line. Owners: the 1.0.23 7A-DF builder owns the
// producer (drivers/claude.ts steer.unread), the consumer (index.ts onSteerUnread) and the line write (index.ts steered append).
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("7A-DF D2 W2-7 unread steer on the real send route", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let stdout = "";
  let gate: string;
  let base: string;
  let desktopHeaders: Record<string, string>;

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const api = (method: string, path: string, body?: unknown) => request(method, path, body);
  const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
  const getBot = async (id: string) => (await desktopApi("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);
  const waitFor = async (predicate: () => Promise<boolean>, what: string, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-unread-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    gate = join(home, "unread-steer.gate");
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        // final-steer: the answer ends once a message arrived; its follow-up turn starts 6 s later, past the driver's 2 s wait, so the steer is never read
        claudeUnread: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "final-steer", FAKE_CLAUDE_FOLLOWUP_DELAY_MS: "6000", FIXTURE_STEER_ACK_GATE: gate },
          config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
        },
      },
    }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", "data:text/javascript," + encodeURIComponent(`
      // hold the real adapter's acknowledgement after its checked write, so the turn can end (steer.unread) before the route writes the line
      const fs = await import('node:fs');
      const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
      const create = ClaudeDriver.create;
      ClaudeDriver.create = async function(input) {
        const instance = await create.call(this, input);
        const gate = input.environment.FIXTURE_STEER_ACK_GATE;
        if (!gate) return instance;
        instance.adapter.onEvent((e) => { if (e.type === 'content.delta' && e.delta === 'Writing the final answer') fs.writeFileSync(gate + '.final', 'final answer streaming'); if (e.type === 'steer.unread' || e.type === 'turn.completed') console.log('FIXTURE-EVENT ' + e.type + ' ' + JSON.stringify(e.interjectionIds ?? e.stopReason ?? '')); });
        const steer = instance.adapter.steer.bind(instance.adapter);
        instance.adapter.steer = async (...args) => {
          const accepted = await steer(...args);
          if (!accepted) return accepted;
          fs.writeFileSync(gate + '.accepted', 'checked steer accepted');
          while (!fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
          return accepted;
        };
        return instance;
      };
    `), join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stdout += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await api("GET", "/api/desktop-secret");
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 30_000);

  afterAll(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.on("close", () => resolve());
      setTimeout(() => (child.kill("SIGKILL"), resolve()), 5_000).unref?.();
    });
    removeTempDirSync(home);
  });

  it("W2-7 a steer whose turn ended unread before its line was written gets the unread mark on the line the route writes", async () => {
    const modelSelection = { instanceId: "claudeUnread", model: "claude-sonnet-5-5" };
    const created = (await api("POST", "/api/bots", { modelSelection })).body.bot;
    expect((await desktopApi("PATCH", `/api/bots/${created.id}`, { modelSelection })).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${created.id}/messages`, { text: "first unread turn", threadId: created.threadId })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id))?.busy === true, "the turn to start");
    // steer only once the final answer is streaming: a tool result after the write would count as the CLI reading it
    await waitFor(async () => existsSync(gate + ".final"), "the final answer to stream");
    const sendId = "send_unread_7a_0001";
    const delayed = desktopApi("POST", `/api/bots/${created.id}/messages`, { text: "and also this", threadId: created.threadId, sendId });
    await waitFor(async () => existsSync(gate + ".accepted"), "the checked steer write");
    // the route has not answered and has written no line: the turn settles, the driver says the steer was never read
    expect(await Promise.race([delayed.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 100))])).toBe(false);
    expect((await getBot(created.id)).messages.some((m: any) => m.role === "user" && m.sendId === sendId)).toBe(false);
    await waitFor(async () => (await getBot(created.id))?.busy === false, "the turn to settle", 40_000);
    writeFileSync(gate, "open");
    const answered = await delayed;
    expect(answered.status, JSON.stringify(answered.body)).toBe(202);
    expect(answered.body.steered).toBe(true);
    const lines = (await getBot(created.id)).messages.filter((m: any) => m.role === "user" && m.sendId === sendId);
    expect(lines).toHaveLength(1);
    expect(lines[0].steerUnread, JSON.stringify({ line: lines[0], log: stdout.split("\n").filter((l) => l.trim()).slice(-25), err: stderr.slice(-800) })).toBe(true); // @T:W2-7-line
    const cards = (await desktopApi("GET", "/api/bots")).body.pendingSends?.[created.threadId] ?? [];
    expect(cards).toMatchObject([{ sendId, state: "refused", text: "and also this", notice: "notConfirmed" }]);
    // the first message, which was never steered, carries no mark
    expect((await getBot(created.id)).messages.filter((m: any) => m.steerUnread === true)).toHaveLength(1);
  }, 90_000);

  it("offers a decision when the unread event arrives after the line", async () => {
    rmSync(gate + ".final", { force: true });
    writeFileSync(gate, "open");
    const modelSelection = { instanceId: "claudeUnread", model: "claude-sonnet-5-5" };
    const bot = (await api("POST", "/api/bots", { modelSelection })).body.bot;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection })).status).toBe(200);
    const send = (text: string) => desktopApi("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
    expect((await send("first unread turn")).status).toBe(202);
    await waitFor(async () => existsSync(gate + ".final"), "final answer streaming");
    const sent = await send("and include the figures");
    expect(sent.body).toMatchObject({ steered: true });
    expect((await getBot(bot.id)).busy).toBe(true);
    await waitFor(async () => (await getBot(bot.id)).busy === false, "turn settled");
    const cards = (await desktopApi("GET", "/api/bots")).body.pendingSends?.[bot.threadId] ?? [];
    expect(cards).toMatchObject([{ queueId: sent.body.message.queueId, state: "refused", notice: "notConfirmed" }]);
  }, 90000);
});
