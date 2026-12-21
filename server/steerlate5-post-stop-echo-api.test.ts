// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

it.each(["echo", "transport loss"])("a late %s after a confirmed owner Stop does not dispatch the steer again", async answer => {
  const builtIn = pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href;
  const fakeDriver = pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href;
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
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
        const unlisten = listen((event, source) => listener(event.type === 'turn.completed' && event.stopReason === 'interrupted'
          ? { ...event, ok: true, stopReason: 'cancelled' } : event, source));
        return () => { listeners.delete(listener); unlisten(); };
      };
      adapter.sendTurn = async args => {
        const accepted = await send(args);
        turns.set(args.threadId, accepted.turnId);
        return accepted;
      };
      adapter.steer = async (threadId, text, beforeWrite, interjectionId) => {
        await steer(threadId, text, beforeWrite);
        const turnId = turns.get(threadId);
        const afterStop = new Promise(resolve => {
          const timer = setInterval(() => {
            if (!fs.existsSync(join(dir, 'answer-go'))) return;
            clearInterval(timer);
            resolve();
          }, 20);
          timer.unref();
        });
        if (${JSON.stringify(answer)} === 'transport loss') {
          await afterStop;
          fs.writeFileSync(join(dir, 'answer-sent'), '1');
          throw new Error('Fixture acknowledgement transport closed');
        }
        void afterStop.then(() => {
          const echo = { eventId: randomUUID(), provider: instance.driverKind, providerInstanceId: input.instanceId,
            createdAt: new Date().toISOString(), type: 'steer.confirmed', threadId, turnId, interjectionId };
          for (const listener of listeners) listener(echo);
          fs.writeFileSync(join(dir, 'answer-sent'), String(listeners.size));
        });
        return 'uncertain';
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const file = join(dir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.echoStop = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_STEER: '1',
      FAKE_LATE_PLAIN_SESSION: '1', FAKE_LATE_STOP_PROOF: '1', FAKE_LATE_DUMP_FRAME: '1',
      FAKE_LATE_REPLY_DELAY_MS: '20000', FAKE_LATE_DUMP: join(dir, 'echo-dump') } };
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
    expect({ status: row()?.status, writes: dump().filter(line => line.prompt || line.steered).length }).toEqual({
      status: answer === "echo" ? expect.stringMatching(/^(delivered|unconfirmed)$/) : "unconfirmed", writes: 2,
    });
  } finally { await fixture.close(); }
}, 90_000);
