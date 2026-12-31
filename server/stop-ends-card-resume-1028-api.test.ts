// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner answers a connection or key card while the bot works, which leaves "Continue the task that paused for it" waiting behind that
// turn. When the owner then presses Stop, the bot stays stopped (1.0.28, STOPFOLLOWUP); without a Stop it goes on by itself, as before.
// A booted server and a stand-in Claude that holds its turn open (testing/fake-engine-end.ts).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const instrumentation = (dir: string) => `${POWER_BLOCK_UNWRAP_SOURCE}
const fs = await import('node:fs'); const path = await import('node:path');
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
const claude = Object.values(cfg.instances).find(entry => entry.driver === 'claudeAgent');
claude.environment = { ...claude.environment, FAKE_ENGINE_END_DIR: ${JSON.stringify(dir)} }; fs.writeFileSync(file, JSON.stringify(cfg));
`;
type Kind = "secret" | "connector";
type Place = "chat" | "room";

describe.skipIf(process.platform === "win32")("a card answered during the turn", () => {
  let fixture: VerificationServer, headers: Record<string, string> = {}, dir: string, count = 0;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const answer = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer;
  };
  const login = async () => { headers = {}; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret }; };
  const prompts = (): string[] => { try { return readFileSync(join(dir, "prompts.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).text); } catch { return []; } };
  const goesOn = (label: string) => prompts().filter(text => text.includes("update: the user") && text.includes(label));
  const busy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "murage-card-resume-"));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(dir) });
    await login();
  }, 150_000);
  afterAll(async () => { await fixture?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  /** A bot in the middle of a turn, whose earlier card the owner has just answered. */
  const answeredMidTurn = async (kind: Kind, place: Place, onThisComputer = false, calendar = false) => {
    const n = ++count, label = `Fixture ${kind} ${n}`, model = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: `Alpha ${n}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { ...(onThisComputer ? { computer: "local", acknowledgeLocalAuto: true } : { computer: "off" }), browser: false, composio: false });
    const room = place === "room" ? (await api("POST", "/api/groups", { name: `Room ${n}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string } : undefined;
    let threadId = room?.threadId ?? bot.threadId;
    let routinePath: string | undefined, runId: string | undefined;
    const say = (text: string) => api("POST", room ? `/api/groups/${room.id}/messages` : `/api/bots/${bot.id}/messages`, { text });
    if (calendar) {
      const { routine } = await api("POST", "/api/routines", { botId: bot.id, name: label, prompt: "Write a report",
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
      routinePath = `/api/routines/${routine.id}`;
      const { run } = await api("POST", routinePath + "/run");
      await expect.poll(async () => {
        const first = (await api("GET", "/api/routines")).runs.find((r: any) => r.id === run.id);
        threadId = first.threadId;
        return first.status;
      }, { timeout: 40_000 }).toBe("completed");
    } else await say(`Hello number ${n}`);
    const reply = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages.findLast((row: any) => row.role === "bot" && row.kind === "text");
    await expect.poll(async () => Boolean(await reply()), { timeout: 40_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    // the bot's reply is saved as the card it raised (a stand-in engine calls no tool)
    const id = (await reply()).id as string;
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const { text: _text, ...saved } = JSON.parse((db.prepare("SELECT json FROM messages WHERE id=?").get(id) as { json: string }).json);
      const card = kind === "secret" ? { secret: { target: "openaiApiKey", label, description: "Fixture", placeholder: "", helpUrl: "", requestKey: `card-${n}` } }
        : { connector: { slug: "gmail", label, description: "Fixture", status: "connected", resumeKey: `card-${n}` } };
      expect(db.prepare("UPDATE messages SET kind=?,text=NULL,json=? WHERE id=?").run(kind, JSON.stringify({ ...saved, kind, ...card }), id).changes).toBe(1);
    } finally { db.close(); await fixture.restart(); await login(); }
    const prompt = `please __fixture_end_text_${kind}-${n}__`;
    if (routinePath) {
      await api("PATCH", routinePath, { prompt });
      runId = (await api("POST", routinePath + "/run")).run.id;
    } else await say(prompt);
    await expect.poll(() => prompts().some(text => text.includes(`_${kind}-${n}__`)), { timeout: 40_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 10_000 }).toBe(true);
    await api("POST", `/api/bots/${bot.id}/${kind === "secret" ? `secret-cards/${id}/dismiss` : `connector-cards/${id}/resume`}`, { threadId });
    expect(goesOn(label), "it waits for the running turn").toEqual([]);
    return { bot, room, threadId, label, runId, finish: () => writeFileSync(join(dir, `${kind}-${n}`), "finish") };
  };

  it("a routine that finishes normally continues the answered card", async () => {
    const { label, finish } = await answeredMidTurn("connector", "chat", false, true);
    finish();
    await expect.poll(() => goesOn(label).length, { timeout: 30_000 }).toBe(1);
  }, 120_000);

  it.each(["secret", "connector"] as const)("calendar cancellation ends the queued %s continuation", async kind => {
    const { bot, label, runId, threadId } = await answeredMidTurn(kind, "chat", false, true);
    const before = prompts();
    const { run } = await api("POST", `/api/routine-runs/${runId}/cancel`);
    expect(run).toMatchObject({ status: "cancelled", threadId });
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(goesOn(label)).toEqual([]);
    expect(prompts()).toEqual(before);
    const text = `separate question after cancelling ${kind}`;
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    await expect.poll(() => prompts().at(-1), { timeout: 30_000 }).toContain(text);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    expect(goesOn(label)).toEqual([]);
  }, 120_000);

  it.each([["secret", "chat", "button"], ["connector", "chat", "button"], ["connector", "chat", "everywhere"], ["connector", "room", "button"], ["secret", "room", "button"], ["secret", "room", "browser window"], ["connector", "chat", "this computer"]] as const)(
    "the owner's Stop also ends what waited for the %s card (%s, %s)", async (kind, place, how) => {
      const { bot, room, threadId, label } = await answeredMidTurn(kind, place, how === "this computer");
      if (how === "this computer") expect(await api("POST", "/api/local-computer/interrupt", {})).toEqual({ ok: true, stopped: [{ botId: bot.id, threadId }] });
      else if (how === "browser window") await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      else if (room) await api("POST", `/api/groups/${room.id}/interrupt`, { threadId });
      else await api("POST", `/api/bots/${bot.id}/interrupt`, how === "everywhere" ? { all: true } : { threadId });
      await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 2_500)); // the follow-up started within 0.3 s of the Stop
      expect(goesOn(label)).toEqual([]);
      expect(await busy(bot.id)).toBe(false);
    }, 120_000);

  it.each([["secret", "chat"], ["connector", "room"]] as const)("without a Stop the bot goes on after the %s card (%s)", async (kind, place) => {
    const { label, finish } = await answeredMidTurn(kind, place);
    finish();
    await expect.poll(() => goesOn(label).length, { timeout: 30_000 }).toBe(1);
  }, 120_000);
});
