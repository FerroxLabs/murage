// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { armDiskFull, DISK_FULL_SEAM_SOURCE, diskFullLog, freeDisk } from "./testing/disk-full-after-commit.ts";
import { launchVerificationServer } from "../scripts/control-murage.ts";

it.each([["echo", "a confirmed owner Stop"], ["echo then refusal", "before a Stop"], ["transport loss", "a confirmed owner Stop"], ["echo", "a failed turn"], ["acceptance", "a failed turn"], ["refusal", "a failed turn"],
  ["refusal", "Delete and reuse"], ["refusal", "Forget"], ["refusal", "a confirmed owner Stop"],
  ["echo first", "full disk"], ["echo last", "full disk"], ["echo first", "locked database"], ["echo last", "locked database"],
  ["echo first", "no fault"], ["echo last", "no fault"], ["acceptance", "a newer turn"]] as const)("a late %s after %s: the steer is sent again only on a refusal, once", async (answer, end) => {
  const paired = answer === "echo first" || answer === "echo last";
  const builtIn = pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href;
  const fakeDriver = pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href;
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${paired ? DISK_FULL_SEAM_SOURCE : ""}
    const change = ${JSON.stringify(end)};
    if (change === 'Forget') process.env.MURAGE_MEMCORE = '1';
    const fs = await import('node:fs'), { join } = await import('node:path');
    const { randomUUID } = await import('node:crypto');
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(builtIn)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(fakeDriver)});
    const driver = makeLateTerminalDriver({ fencedDefaults: true }), create = driver.create.bind(driver);
    const dir = process.env.MURAGE_DATA_DIR;
    driver.create = async input => {
      const instance = await create(input), adapter = instance.adapter;
      const send = adapter.sendTurn.bind(adapter), steer = adapter.steer.bind(adapter), listen = adapter.onEvent.bind(adapter);
      const listeners = new Set(), turns = new Map();
      adapter.onEvent = listener => {
        listeners.add(listener);
        const fails = change !== 'a confirmed owner Stop';
        const unlisten = listen((event, source) => {
          if (fails && event.type === 'item.completed') return; // that turn ends with nothing written
          listener(fails && event.type === 'turn.completed' ? { ...event, ok: false, stopReason: 'error' }
            : event.type === 'turn.completed' && event.stopReason === 'interrupted' ? { ...event, ok: true, stopReason: 'cancelled' } : event, source);
        });
        return () => { listeners.delete(listener); unlisten(); };
      };
      adapter.sendTurn = async args => {
        const old = turns.get(args.threadId);
        const accepted = await send(args);
        if (old && change === 'a newer turn') setTimeout(() => {
          for (const listener of listeners) listener({ eventId: randomUUID(), provider: instance.driverKind, providerInstanceId: input.instanceId,
            createdAt: new Date().toISOString(), type: 'turn.completed', ok: false, stopReason: 'error', threadId: args.threadId, turnId: old });
          fs.writeFileSync(join(dir, 'old-end'), '1');
        }, 100);
        turns.set(args.threadId, accepted.turnId);
        return accepted;
      };
      if (${paired} || change === 'Delete and reuse' || change === 'Forget' || change === 'a newer turn') adapter.steerReadyWaitMs = 300;
      adapter.steer = async (threadId, text, beforeWrite, interjectionId) => {
        await steer(threadId, text, beforeWrite);
        if (text.includes('Replacement request')) return 'uncertain';
        const turnId = turns.get(threadId);
        const afterStop = new Promise(resolve => {
          const timer = setInterval(() => {
            if (!fs.existsSync(join(dir, 'answer-go'))) return;
            clearInterval(timer);
            resolve();
          }, 20);
          timer.unref();
        });
        if (${paired}) {
          await afterStop;
          const echo = () => {
            for (const listener of listeners) listener({ eventId: randomUUID(), provider: instance.driverKind, providerInstanceId: input.instanceId,
              createdAt: new Date().toISOString(), type: 'steer.confirmed', threadId, turnId, interjectionId });
            fs.writeFileSync(join(dir, 'echo-sent'), '1');
          };
          fs.writeFileSync(join(dir, 'answer-sent'), '1');
          if (${JSON.stringify(answer)} === 'echo first') echo(); else setTimeout(echo, 100);
          return 'delivered';
        }
        if (['acceptance', 'refusal'].includes(${JSON.stringify(answer)})) {
          await afterStop;
          if (change === 'Forget') {
            const { forgetOne } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/memory/forget-one.ts")).href)});
            await forgetOne(['Steer'], { botId: fs.readFileSync(join(dir, 'answer-go'), 'utf8'), threadId });
          }
          fs.writeFileSync(join(dir, 'answer-sent'), '1');
          return ${JSON.stringify(answer)} === 'refusal' ? 'rejected' : 'delivered';
        }
        if (${JSON.stringify(answer)} === 'transport loss') {
          await afterStop;
          fs.writeFileSync(join(dir, 'answer-sent'), '1');
          throw new Error('Fixture acknowledgement transport closed');
        }
        const echoed = afterStop.then(() => {
          const echo = { eventId: randomUUID(), provider: instance.driverKind, providerInstanceId: input.instanceId,
            createdAt: new Date().toISOString(), type: 'steer.confirmed', threadId, turnId, interjectionId };
          for (const listener of listeners) listener(echo);
          fs.writeFileSync(join(dir, 'answer-sent'), String(listeners.size));
        });
        if (${JSON.stringify(answer)} === 'echo then refusal') {
          await echoed;
          return 'rejected';
        }
        return 'uncertain';
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const file = join(dir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.echoStop = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_STEER: '1',
      FAKE_LATE_PLAIN_SESSION: '1', FAKE_LATE_STOP_PROOF: '1', FAKE_LATE_DUMP_FRAME: '1',
      FAKE_LATE_REPLY_DELAY_MS: ${JSON.stringify(end === "a failed turn" ? "12000" : paired ? "5000" : "20000")}, FAKE_LATE_DUMP: join(dir, 'echo-dump') } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  const dir = fixture.info.dataDir;
  try {
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const api = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + route, { method, headers: { "content-type": "application/json",
        "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const dump = () => {
      const file = join(dir, "echo-dump");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { prompt?: boolean; steered?: boolean }) : [];
    };
    const read = <T>(query: (db: DatabaseSync) => T) => {
      const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
      try { return query(db); } finally { db.close(); }
    };
    const created = await api("POST", "/api/bots", { name: "Echo fixture", modelSelection: { instanceId: "echoStop", model: "late-1" } });
    expect(created.status).toBe(201);
    const { id, threadId } = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const messages = `/api/bots/${id}/messages`, sendId = "fixture-after-stop-echo", ownerSend = "fixture-before-stop-echo";
    expect((await api("POST", messages, { text: "Owner turn held before reply", sendId: ownerSend })).status).toBe(202);
    await expect.poll(() => dump().filter(line => line.prompt).length, { timeout: 15_000 }).toBe(1);
    expect((await api("POST", messages, { text: "Steer held before echo", sendId })).body).toMatchObject({ steered: true });
    const row = () => read(db => db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=?").get(threadId, sendId));
    expect(row()).toEqual({ status: "unconfirmed" });
    if (paired) {
      const lock = new DatabaseSync(join(dir, "messages.db"));
      try {
        if (end === "full disk") await armDiskFull(dir, "UPDATE messages SET at=", "echo", "each");
        if (end === "locked database") lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
        writeFileSync(join(dir, "answer-go"), "");
        await expect.poll(() => existsSync(join(dir, "answer-sent"))).toBe(true);
        if (end === "full disk") await expect.poll(() => diskFullLog(dir)).toContain("full echo");
        await new Promise(resolve => setTimeout(resolve, 750));
      } finally {
        lock.close();
        await freeDisk(dir);
      }
      await expect.poll(() => existsSync(join(dir, "echo-sent")), { timeout: 10_000 }).toBe(true);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy, { timeout: 20_000 }).toBe(false);
      const result = async () => {
        const rows = (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
        return { lines: rows.filter((m: any) => m.text === "Steer held before echo").map((m: any) => m.steerUnconfirmed === true),
          notices: rows.filter((m: any) => m.tool?.notice).length, prompts: dump().filter(line => line.prompt).length };
      };
      await expect.poll(result, { timeout: 15_000 }).toEqual({ lines: [true], notices: 1, prompts: 1 });
      return;
    }
    if (end === "a newer turn") {
      const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
      await expect.poll(busy, { timeout: 30_000 }).toBe(false);
      expect((await api("POST", messages, { text: "A different question", sendId: "fixture-new-question" })).status).toBe(202);
      await expect.poll(() => existsSync(join(dir, "old-end")), { timeout: 15_000 }).toBe(true);
      writeFileSync(join(dir, "answer-go"), "");
      await expect.poll(() => existsSync(join(dir, "answer-sent"))).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 500));
      const rows = (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
      expect({ busy: await busy(), prompts: dump().filter(line => line.prompt).length,
        original: rows.filter((m: any) => m.text === "Steer held before echo").map((m: any) => m.steerUnconfirmed === true),
        newer: rows.filter((m: any) => m.text === "A different question").length }).toEqual({ busy: true, prompts: 2, original: [true], newer: 1 });
      return;
    }
    if (end === "Delete and reuse" || end === "Forget") {
      const current = (thread: string) => read(db => db.prepare("SELECT seq, queue_id, text, status FROM owner_sends WHERE thread_id=? AND send_id=?").get(thread, sendId));
      const original = current(threadId)!;
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy, { timeout: 30_000 }).toBe(false);
      if (end === "Delete and reuse") {
        expect((await api("DELETE", `/api/bots/${id}`)).status).toBeLessThan(300);
        const replacement = (await api("POST", "/api/bots", { name: "Replacement", modelSelection: { instanceId: "echoStop", model: "late-1" } })).body.bot;
        const path = `/api/bots/${replacement.id}`;
        expect((await api("PATCH", path, { computer: "off", browser: false, composio: false })).status).toBe(200);
        expect((await api("POST", path + "/messages", { text: "New turn", sendId: ownerSend })).status).toBe(202);
        await expect.poll(() => dump().filter(line => line.prompt).length, { timeout: 15_000 }).toBe(2);
        expect((await api("POST", path + "/messages", { text: "Replacement request", sendId })).body).toMatchObject({ steered: true });
        const before = current(replacement.threadId)!;
        expect(before).toMatchObject({ seq: original.seq, text: "Replacement request", status: "unconfirmed" });
        expect(before.queue_id).not.toBe(original.queue_id);
        writeFileSync(join(dir, "answer-go"), id);
        await expect.poll(() => existsSync(join(dir, "answer-sent"))).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(current(replacement.threadId)).toEqual(before);
        expect(JSON.stringify((await api("GET", `/api/threads/${replacement.threadId}/messages`)).body.messages)).not.toContain("Steer held before echo");
        expect(dump().filter(line => line.prompt || line.steered)).toHaveLength(4);
      } else {
        writeFileSync(join(dir, "answer-go"), id);
        await expect.poll(() => existsSync(join(dir, "answer-sent")), { timeout: 20_000 }).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 2_500));
        expect(current(threadId)?.status).toBe("refused");
        expect(current(threadId)?.text).not.toContain("Steer");
        expect(dump().filter(line => line.prompt)).toHaveLength(1);
      }
      return;
    }
    if (end === "a failed turn") {
      const now = () => read(db => ({ ...db.prepare("SELECT status, (SELECT COUNT(*) FROM messages m WHERE m.thread_id=s.thread_id AND json_extract(m.json,'$.sendId')=s.send_id) AS lines, (SELECT json_extract(m.json,'$.steerUnconfirmed') FROM messages m WHERE m.thread_id=s.thread_id AND json_extract(m.json,'$.sendId')=s.send_id) AS unsure, (SELECT json_extract(substr(f.name,instr(f.name,char(10))+1),'$.state') FROM transcript_index_state f WHERE f.name>='follow_up_1029:'||s.queue_id||char(10) AND f.name<'follow_up_1029:'||s.queue_id||char(11)) AS state FROM owner_sends s WHERE thread_id=? AND send_id=?").get(threadId, sendId) }));
      const shown = { status: "unconfirmed", lines: 1, unsure: 1, state: "review" };
      await expect.poll(now, { timeout: 20_000 }).toEqual(shown);
      writeFileSync(join(dir, "answer-go"), "");
      await expect.poll(() => existsSync(join(dir, "answer-sent")), { timeout: 10_000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 3_000));
      const prompts = dump().filter(line => line.prompt).length;
      const transcript = (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
      expect(transcript.filter((m: any) => m.tool?.notice)).toHaveLength(answer === "refusal" ? 0 : 1);
      // that the engine had the words is no answer to them; a refusal says that it never took them
      if (answer === "refusal") expect({ now: now(), prompts }).toEqual({ now: { status: "started", lines: 1, unsure: 0, state: "claimed" }, prompts: 2 });
      else expect({ now: now(), prompts }).toEqual({ now: shown, prompts: 1 });
      return;
    }
    if (answer === "echo then refusal") {
      writeFileSync(join(dir, "answer-go"), "");
      await expect.poll(() => existsSync(join(dir, "answer-sent"))).toBe(true);
      const lines = (await api("GET", `/api/threads/${threadId}/messages`)).body.messages.filter((m: any) => m.sendId === sendId);
      expect({ row: row(), lines }).toMatchObject({ row: { status: "delivered" }, lines: [{ steered: true, steerUnconfirmed: false }] });
      expect(dump().filter(line => line.prompt || line.steered)).toHaveLength(2);
      return;
    }
    const receipt = await api("GET", `/api/bots/${id}/turn-state?threadId=${threadId}&sendId=${ownerSend}`);
    expect(receipt.status).toBe(200);
    const { attemptId, receiptRevision, bindingEpoch, turnId } = receipt.body;
    const stop = await api("POST", `/api/bots/${id}/interrupt`, { contract: 1, actionId: "fixture-stop", threadId,
      sendId: ownerSend, attemptId, receiptRevision, bindingEpoch, turnId });
    expect(stop).toMatchObject({ status: 200, body: { stopped: true, unconfirmed: false, receipt: { terminalOutcome: "stopped" } } });
    writeFileSync(join(dir, "answer-go"), "");
    await expect.poll(() => existsSync(join(dir, "answer-sent")), { timeout: 10_000 }).toBe(true);
    expect(Number(readFileSync(join(dir, "answer-sent"), "utf8"))).toBeGreaterThan(0);
    expect((await fetch(`${fixture.info.url}/api/health`)).status).toBe(200);
    const cards = (await api("GET", "/api/bots")).body.pendingSends?.[threadId] ?? [];
    expect({ status: row()?.status, writes: dump().filter(line => line.prompt || line.steered).length, cards }).toMatchObject({
      status: "refused", writes: 2, cards: [{ sendId, state: "refused", stopGen: expect.any(String) }],
    });
  } finally { await fixture.close(); }
}, 90_000);
