// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

it.each(["move team", "share across teams"])("a large roster can %s without revoking an unrelated owner receipt", async change => {
  const fixture = await launchVerificationServer();
  onTestFinished(() => fixture.close());
  let headers: Record<string, string> = { "content-type": "application/json" };
  const api = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.ok, `${method} ${route} returned ${response.status}`).toBe(true);
    return await response.json() as any;
  };
  const login = async () => {
    const { secret } = await api("GET", "/api/desktop-secret");
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  };
  await login();
  const model = (await api("GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  const modelSelection = { instanceId: "verification", model };
  const { bot: moved } = await api("POST", "/api/bots", { name: "Moved", section: "First team", modelSelection });
  const { bot: other } = await api("POST", "/api/bots", { name: "Unrelated", section: "Second team", modelSelection });
  const { group: room } = await api("POST", "/api/groups", { name: "Fixture room", memberIds: [moved.id] });
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const target = bots.find((bot: any) => bot.id === moved.id);
  const task = target.tasks[0], count = 150_000;
  target.tasks = Array.from({ length: count }, (_, n) => n === 0 ? task : { ...task, threadId: `fixture-thread-${n}` });
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart();
  await login();

  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  onTestFinished(() => db.close());
  db.exec("PRAGMA busy_timeout=10000");
  const last = `fixture-thread-${count - 1}`;
  // Wait for boot to reconcile the fixture's old history before preparing the receipts.
  await expect.poll(() => db.prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(last), { timeout: 60_000 }).toBeDefined();
  const record = db.prepare(`INSERT INTO memory_records VALUES(
    ?,1,(SELECT id FROM memory_scopes WHERE kind=? AND owner_key=?),'constraint','Fixture fact','owner-statement','active',1,1,NULL,NULL,1)`);
  const receipt = db.prepare(`INSERT INTO memory_disclosures
    (bundle_id,thread_id,driver_instance,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at)
    SELECT ?,?,'fixture',?,'[]','[]',policy_revision,deletion_epoch,1,'delivered',1 FROM memory_meta WHERE id=1`);
  db.exec("BEGIN IMMEDIATE");
  for (const [id, kind, owner, reader] of [
    ["unrelated", "conversation", other.threadId, other.threadId],
    ["moved-thread", "conversation", moved.threadId, moved.threadId],
    ["last-task", "conversation", last, other.threadId],
    ["moved-room", "room", room.id, other.threadId],
    ["moved-bot", "bot", moved.id, other.threadId],
  ]) {
    record.run(id, kind, owner);
    receipt.run(id, reader, JSON.stringify([{ id, version: 1 }]));
  }
  db.exec("COMMIT");
  const states = () => Object.fromEntries(db.prepare("SELECT bundle_id,state FROM memory_disclosures WHERE driver_instance='fixture'").all().map(row => [row.bundle_id, row.state]));
  const expected = { unrelated: "delivered", "moved-thread": "revoked", "last-task": "revoked", "moved-room": "revoked", "moved-bot": "revoked" };
  expect(states()).toEqual(Object.fromEntries(Object.keys(expected).map(id => [id, "delivered"])));

  if (change === "move team") {
    const result = await api("PATCH", `/api/bots/${moved.id}`, { section: "Second team" });
    expect(result.bot.section).toBe("Second team");
  } else {
    const result = await api("PATCH", `/api/bots/${moved.id}/sharing`, { mode: "all" });
    expect(result).toMatchObject({ partitioned: true, sharedWith: { mode: "all" } });
  }
  expect(states()).toEqual(expected);
}, 300_000);
