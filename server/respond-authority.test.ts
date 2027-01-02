import { fixtureDisplayApi } from './testing/display-fixture.ts';
import { prepareFixtureRecall } from './testing/recall-ready-fixture.ts';
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who may answer a card, over real HTTP with the fake ACP agent asking.
//
// A card is the owner's decision. The desktop app proves itself with its
// per-launch secret; the paired phone's companion proves itself with the
// launch credential the desktop (or `murage start`) gave both processes.
// Anything else on loopback (a script, or a bot's own shell under Full
// access) may say no to a card but never yes: not allow, not "Allow for this
// task", and not an answer to a question on the owner's behalf. Otherwise the
// stop line is a card the bot can click itself.
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is
// probed from the fixture band, clear of the live app's 8799.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
/** Outside its folder: the stop line holds under Full access. */
const DELETE_OUTSIDE = "rm -rf ~/Documents/old";
/** Inside its own folder: Full access takes it for the owner, Auto stops. */
const CLEAN_BUILD = "rm -rf build";
/** The launch credential shared by the harness and its companion. */
const COMPANION_TOKEN = "c".repeat(64); // the suite's launch secret (server/testing/setup.ts)
const pairedPhone = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
/** The fake engine says its tool servers are up, as Grok does (_x.ai/mcp_initialized). Without it only an owner turn runs: every
 * other audience refuses on unproven mounts (acp/core.ts refusalDue, fail closed), before any card can be raised. */
const mountsReady = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" };

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";

const rawRequest = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const message = method === "POST" && /^\/api\/bots\/([^/]+)\/messages$/.exec(path);
  if (message && typeof (body as {threadId?:unknown})?.threadId === 'string') {
    // Prepare the real serving view before this fixture's turn; retain all authority assertions.
    await prepareFixtureRecall(join(home, '.murage'), message[1]!, (body as {threadId:string}).threadId);
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const request = fixtureDisplayApi(() => join(home, '.murage', 'messages.db'), rawRequest);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const threadMessages = async (threadId: string) => ((await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
const cardById = async (threadId: string, requestId: string) => (await threadMessages(threadId)).find((m) => m.card?.requestId === requestId)?.card;
const liveCard = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.card?.requestId && m.card?.answered === undefined && !m.card?.dismissed) ?? null;

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function waitIdle(botId: string, threadId: string, ms = 20_000) {
  return poll(async () => {
    const bot = (await desktopApi("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId);
    const task = bot?.tasks?.find((t: any) => t.threadId === threadId);
    return task && !task.busy ? task : null;
  }, ms);
}

/** A Full access bot stopped at the stop line, waiting on its card. */
async function stoppedBot(name: string, origin = desktopHeaders) {
  const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId: "deleter", model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "tidy my documents" }, origin)).status).toBe(202);
  const card = await poll(() => liveCard(bot.threadId), 20_000);
  expect(card, `the stop line raised no card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
  if (origin === desktopHeaders) expect(card.card.taskAllowKey).toBeTruthy();
  return { bot, requestId: card.card.requestId as string };
}

/** Every way a caller can fail to prove it is the desktop or the paired phone. */
const unproven: Array<[string, () => Record<string, string>]> = [
  ["no headers at all", () => ({})],
  ["the companion marker alone", () => ({ "x-murage-companion": "1" })],
  ["a guessed companion credential", () => ({ "x-murage-companion": "1", "x-murage-companion-token": "e".repeat(64) })],
  ["the desktop marker without its secret", () => ({ "x-murage-surface": "desktop" })],
  ["the desktop secret behind the companion marker", () => ({ ...desktopHeaders, "x-murage-companion": "1" })],
];

describe.skipIf(process.platform === "win32")("answering a card needs the owner's surface", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_799, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-respond-authority-");
    // A disposable home: OS temp, or the checkout's .murage-scratch on Linux.
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        instances: {
          deleter: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_COMMAND: DELETE_OUTSIDE, ...mountsReady },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          cleaner: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_COMMAND: CLEAN_BUILD, ...mountsReady },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          asker: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "elicitation-form", ...mountsReady },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
        },
      }),
    );
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", new URL("./testing/recall-ready-preload.mjs", import.meta.url).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_COMPANION_TOKEN: COMPANION_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it(
    "a local caller without owner proof cannot approve a stop-line card and may decline one it can see",
    async () => {
      const { bot, requestId } = await stoppedBot("Stopped deleter");
      for (const [label, headers] of unproven) {
        for (const route of [`/api/threads/${bot.threadId}/respond`, `/api/bots/${bot.id}/respond`]) {
          for (const answer of [{ behavior: "allow" }, { behavior: "allow", allowForTask: true }, { behavior: "answer", message: "go ahead" }]) {
            const tried = await rawRequest("POST", route, { threadId: bot.threadId, requestId, ...answer }, headers());
            expect(tried.status, `${label} answered ${JSON.stringify(answer)} on ${route}: ${JSON.stringify(tried.body)}`).toBe(403);
          }
        }
      }
      expect((await cardById(bot.threadId, requestId))?.answered).toBeUndefined();
      const desktopRoute = `/api/threads/${bot.threadId}/respond`;
      for (const behavior of ["allow", "deny"]) {
        expect(await request("POST", desktopRoute, { requestId, behavior })).toEqual({ status: 409, body: { error: "request_unavailable" } });
      }
      expect((await desktopApi("POST", desktopRoute, { requestId, behavior: "deny" })).status).toBe(200);
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
      const visible = await stoppedBot("Visible stop-line card", {});
      const denied = await request("POST", `/api/threads/${visible.bot.threadId}/respond`, { requestId: visible.requestId, behavior: "deny" });
      expect(denied.body).toMatchObject({ ok: true, outcome: "rejected" });
      expect(await waitIdle(visible.bot.id, visible.bot.threadId)).not.toBeNull();
      expect((await cardById(visible.bot.threadId, visible.requestId))?.answered).toBe("deny");
    },
    90_000,
  );

  it(
    "a turn an unproven caller starts is judged like a webhook turn: Full access does not apply and the card holds",
    { tags: ["nightly"], timeout: 180_000 },
    async () => {
      const made = async (name: string) => {
        const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId: "cleaner", model: "fake-model" } });
        expect(created.status).toBe(201);
        const bot = created.body.bot as { id: string; threadId: string };
        expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
        expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
        return bot;
      };
      // the owner, from the desktop: Full access takes its own folder's clean-up
      const owned = await made("Owner cleaner");
      expect((await desktopApi("POST", `/api/bots/${owned.id}/messages`, { threadId: owned.threadId, text: "clean the build" })).status).toBe(202);
      expect(await waitIdle(owned.id, owned.threadId), `stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      expect((await threadMessages(owned.threadId)).filter((m) => m.card?.requestId)).toHaveLength(0);

      // the same words from a caller with no proof: a card that waits, raised
      // in a turn nobody is watching
      for (const [label, headers] of unproven) {
        const bot = await made(`Unproven cleaner (${label})`);
        expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "clean the build" }, headers())).status).toBe(202);
        const card = await poll(() => liveCard(bot.threadId), 20_000);
        expect(card, `${label}: Full access ran it unasked. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
        // the decision log records the card as raised in an unattended turn
        const shown = await poll(async () => ((await desktopApi("GET", "/api/decisions")).body.decisions as any[])
          .find((row) => row.requestId === card.card.requestId && row.decision === "card-shown") ?? null, 5_000);
        expect(shown, label).toMatchObject({ unattended: true });
        expect(await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" })).toMatchObject({ status: 200 });
        expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
      }
    });

  it(
    "a room send from an unproven caller runs unattended too",
    async () => {
      const room = async (name: string) => {
        const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId: "cleaner", model: "fake-model" } });
        expect(created.status).toBe(201);
        const bot = created.body.bot as { id: string; threadId: string };
        expect((await raiseLevel(desktopApi, bot.id, { computer: "off", browser: false, composio: false, fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
        const other = (await desktopApi("POST", "/api/bots", { name: `${name} peer`, modelSelection: { instanceId: "cleaner", model: "fake-model" } })).body.bot;
        const group = await desktopApi("POST", "/api/groups", { name: `${name} room`, memberIds: [bot.id, other.id], setup: { bulletin: "Fixture only", defaultResponder: { kind: "member", botId: bot.id } } });
        expect(group.status, JSON.stringify(group.body)).toBe(201);
        return group.body.group as { id: string; threadId: string };
      };
      const roomIdle = (groupId: string) => poll(async () => {
        const group = (await desktopApi("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.id === groupId);
        return group && !group.working ? group : null;
      }, 30_000);
      const owned = await room("Owner room");
      expect((await desktopApi("POST", `/api/groups/${owned.id}/messages`, { text: "clean the build" })).status).toBe(202);
      expect(await roomIdle(owned.id)).not.toBeNull();
      expect((await threadMessages(owned.threadId)).filter((m) => m.card?.requestId)).toHaveLength(0);

      const forged = await room("Unproven room");
      expect((await request("POST", `/api/groups/${forged.id}/messages`, { text: "clean the build" })).status).toBe(202);
      const card = await poll(() => liveCard(forged.threadId), 20_000);
      expect(card, `Full access ran an unproven room send unasked. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      const shown = await poll(async () => ((await desktopApi("GET", "/api/decisions")).body.decisions as any[])
        .find((row) => row.requestId === card.card.requestId && row.decision === "card-shown") ?? null, 5_000);
      expect(shown).toMatchObject({ unattended: true });
      await request("POST", `/api/threads/${forged.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
      expect(await roomIdle(forged.id)).not.toBeNull();
    },
    180_000,
  );

  it(
    "the paired phone's companion, holding the launch credential but naming no device, cannot allow a stop-line card, and may deny it",
    async () => {
      const { bot, requestId } = await stoppedBot("Phone nameless deleter", pairedPhone);
      const route = `/api/threads/${bot.threadId}/respond`;
      expect(await request("POST", route, { requestId, behavior: "allow", allowForTask: true }, pairedPhone)).toMatchObject({ status: 403, body: { code: "fresh_auth_unavailable" } });
      expect((await cardById(bot.threadId, requestId))?.answered).toBeUndefined();
      expect((await request("POST", route, { requestId, behavior: "deny" }, pairedPhone)).body).toMatchObject({ ok: true, outcome: "rejected" });
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
    },
    90_000,
  );

  it(
    "records who sent each chat message from what the request proved, never from its body",
    { tags: ["nightly"], timeout: 120_000 },
    async () => {
      const created = await desktopApi("POST", "/api/bots", { name: "Origin recorder", modelSelection: { instanceId: "asker", model: "fake-model" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as { id: string; threadId: string };
      const senders: Array<[string, Record<string, string>, string]> = [
        ["from the desktop", desktopHeaders, "desktop"],
        ["from the paired phone", pairedPhone, "companion"],
        ["from nobody in particular", {}, "unproven"],
        ["from the marker alone", { "x-murage-companion": "1" }, "unproven"],
      ];
      for (const [text, headers] of senders) {
        const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, origin: "desktop" }, headers);
        expect(sent.status, JSON.stringify(sent.body)).toBe(202);
        const card = await poll(() => liveCard(bot.threadId), 20_000);
        expect(card).not.toBeNull();
        // the owner skips: a caller who proves nothing is not shown another reader's card (409)
        expect(await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "skip" })).toMatchObject({ status: 200 });
        expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
      }
      // Recorded: the thread's stored rows, not the display, which since 3ad2b8f428 shows words no owner surface proved as a
      // redacted line (transcript-page.ts storedRowDisplayMetadata: authorship "unknown").
      const shown = await threadMessages(bot.threadId);
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const stored = db.prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").all(bot.threadId).map((row) => JSON.parse(String(row.json)));
      db.close();
      const users = stored.filter((m) => m.role === "user");
      expect(users.map((m) => [m.text, m.origin])).toEqual(senders.map(([text, , origin]) => [text, origin]));
      // and the owner is never shown an unproven line as his own words
      expect(shown.filter((m) => m.role === "user").map((m) => [m.text, m.origin])).toEqual(senders.filter(([, , origin]) => origin !== "unproven").map(([text, , origin]) => [text, origin]));
    });

  it(
    "only the owner's surfaces answer a question; any viewer may skip a visible one",
    async () => {
      const created = await desktopApi("POST", "/api/bots", { name: "Asker", modelSelection: { instanceId: "asker", model: "fake-model" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as { id: string; threadId: string };
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      const ask = async (origin = desktopHeaders) => {
        expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "pick a branch" }, origin)).status).toBe(202);
        const card = await poll(() => liveCard(bot.threadId), 20_000);
        expect(card, `no question card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
        return card.card.requestId as string;
      };
      const answers = [{ id: "environment", selected: ["production"] }, { id: "features", selected: ["cache"] }, { id: "confirm", selected: ["No"] }];

      const route = `/api/threads/${bot.threadId}/respond`;
      const first = await ask();
      for (const [label, headers] of unproven) {
        const tried = await rawRequest("POST", route, { requestId: first, behavior: "answer", answers }, headers());
        expect(tried.status, `${label} answered a question: ${JSON.stringify(tried.body)}`).toBe(403);
      }
      expect((await cardById(bot.threadId, first))?.answered).toBeUndefined();
      const skip = { requestId: first, behavior: "skip" };
      expect(await request("POST", route, { requestId: first, behavior: "answer", answers })).toEqual({ status: 409, body: { error: "request_unavailable" } });
      expect(await request("POST", route, skip)).toEqual({ status: 409, body: { error: "request_unavailable" } });
      expect((await desktopApi("POST", route, skip)).status).toBe(200);
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();

      const visible = await ask({});
      const skipped = await request("POST", route, { requestId: visible, behavior: "skip" });
      expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();

      const second = await ask(pairedPhone);
      const answered = await request("POST", route, { requestId: second, behavior: "answer", answers }, pairedPhone);
      expect(answered.body).toEqual({ ok: true, outcome: "answered" });
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
    },
    90_000,
  );
});
