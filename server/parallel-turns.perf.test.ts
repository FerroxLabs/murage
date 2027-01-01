// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { refillThread, countControlSource, sendCountCommand } from "./testing/bounded-reads.ts";
import { markThreadNotReady, readyImportedThread, writeLineage } from "./memory/lineage-write.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { WALKED, walkMessagesChunk } from "./message-walker.ts";
import { writeIndexState } from "./transcript-backfill.ts";

function seed(file: string, threads: string[]) {
  const db = new DatabaseSync(file);
  try {
    beginWrite(db, "history");
    try {
      const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json,seq) VALUES(?,?,?,?,'text',?,?,?)");
      for (const [index, threadId] of threads.entries()) {
        db.prepare("UPDATE messages SET at=1700000000000,json=json_set(json,'$.at',1700000000000) WHERE thread_id=?").run(threadId);
        let parentId = db.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id=?").get(threadId)?.active_leaf_id;
        const first = Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE thread_id=?").get(threadId)!.n);
        markThreadNotReady(db, threadId);
        const size = index < 8 ? 10_000 : index < 40 ? 1_000 : 440;
        for (let n = 1; n <= size; n++) {
          const id = `line-${index}-${n}`, at = 1700000000000 + n, role = n % 2 ? "user" : "bot";
          const text = `Garden log ${index} entry ${n}. The seedlings in the western bed need watering before the afternoon.`;
          insert.run(threadId, id, at, role, text, JSON.stringify({ id, at, role, kind: "text", text, parentId }), first + n);
          const token = writeLineage(db, { threadId, messageId: id, author: n % 2 ? "owner" : "generated" }, {});
          if (token.lsn <= 0) throw new Error("Missing history");
          parentId = id;
        }
        expect(readyImportedThread(db, threadId)).toBe(true);
        db.prepare("INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id=excluded.active_leaf_id").run(threadId, String(parentId));
        refillThread(db, threadId);
      }
      endWrite(db, "history");
    } catch (error) { undoWrite(db, "history"); throw error; }
    for (const name of WALKED) writeIndexState(db, name, { done: 0, cursor: 0, skipped: 0 });
    while (walkMessagesChunk(db).more) { /* finish the indexes before measuring */ }
  } finally { db.close(); }
}

const instrumentationSource = `
{
  const fs = await import('node:fs'), path = await import('node:path');
  const dir = process.env.MURAGE_DATA_DIR;
  if (fs.existsSync(path.join(dir, 'prepared'))) {
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.start');
    const start = performance.now();
    let last = start, phase = "boot";
    const gaps = { boot: [], active: [], idle: [] };
    const tick = () => {
      const now = performance.now();
      gaps[phase].push([last-start, now-start]);
      last = now;
    };
    const timer = setInterval(tick, 10);
    ${countControlSource(`async command => {
      tick();
      if (command.phase !== "end") {
        phase = command.phase;
        fs.writeFileSync(path.join(dir, phase), "");
        return;
      }
      clearInterval(timer);
      const { profile } = await session.post('Profiler.stop');
      session.disconnect();
      const names = new Map(), parents = new Map();
      for (const { id, callFrame: f, children } of profile.nodes) {
        if (f.url.includes('/server/')) names.set(id, (f.functionName || f.url.split('/').pop()) + ':' + (f.lineNumber + 1));
        for (const c of children || []) parents.set(c,id);
      }
      let at = 0;
      const samples = profile.samples.map((id,i) => {
        at += profile.timeDeltas[i] / 1000;
        const stack = [];
        for (; id && stack.length < 4; id = parents.get(id)) if (names.has(id)) stack.push(names.get(id));
        return [at, stack.join('<')];
      });
      const result = {};
      for (const [key, list] of Object.entries(gaps)) {
        const [from,to] = list.sort(([a,b],[c,d]) => (d-c)-(b-a))[0];
        const hits = {};
        for (const [t,stack] of samples) if (t >= from && t <= to && stack) hits[stack] = (hits[stack] || 0) + 1;
        result[key] = { max: Math.round(to-from), stalls: list.filter(([a,b]) => b-a > 1010).length,
          stacks: Object.entries(hits).sort((a,b) => b[1]-a[1]).slice(0, key === 'active' ? 6 : 2) };
      }
      fs.writeFileSync(path.join(dir, 'end'), JSON.stringify(result));
    }`)}
  }
}
`;

async function parallelReplies(profile: boolean) {
  const server = await launchVerificationServer(process.env, undefined, profile ? { instrumentationSource } : {});
  onTestFinished(() => server.close());
  const dir = server.info.dataDir;
  let headers: Record<string, string> = { "content-type": "application/json" };
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(server.info.url + "/api/" + path, { method: body ? "POST" : "GET", headers, body: JSON.stringify(body) });
    expect(response.ok, `${path.split("/")[0]} ${response.status}`).toBe(true);
    return await response.json() as any;
  };
  const login = async () => {
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret")).secret };
  };
  await login();
  const model = (await api("instances")).instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  const bots: { id: string; threadId: string }[] = [];
  for (let i = 0; i < 40; i++) bots.push((await api("bots", { name: "Gardener " + i, modelSelection: { instanceId: "verification", model } })).bot);
  const threads = bots.map(bot => bot.threadId);
  for (let i = 0; i < 71; i++) threads.push((await api("groups", { name: "Garden " + i, memberIds: [bots[i % 40]!.id, bots[(i+1) % 40]!.id] })).group.threadId);
  for (let i = 0; i < 30; i++) await api("routines", { botId: bots[i]!.id, name: "Check " + i, prompt: "Check soil.", schedule: { type: "once", at: Date.now() + 3_600_000 } });
  await server.stop();
  seed(join(dir, "messages.db"), threads);
  writeFileSync(join(dir, "prepared"), "");
  await server.restart();
  await login();
  const mark = async (phase: string) => {
    sendCountCommand(dir, { phase });
    await expect.poll(() => existsSync(join(dir, phase)), { timeout: 15_000 }).toBe(true);
  };
  if (profile) await mark("active");
  const active = bots.slice(0, 8);
  await Promise.all(active.map(({ id, threadId }) => api(`bots/${id}/messages`, { threadId, text: "Which plants need watering?" })));
  await expect.poll(async () => {
    const roster = (await api("bots?messages=0")).bots;
    if (!active.every(({ id }) => roster.find((bot: any) => bot.id === id)?.busy === false)) return false;
    const pages = await Promise.all(active.map(({ threadId }) => api(`threads/${threadId}/messages?limit=10`)));
    return pages.every(({ messages }) => messages.some((m: any) => m.role === "bot" && m.text === "hello from fake claude"));
  }, { interval: 250, timeout: 60_000 }).toBe(true);
  if (!profile) return;
  await mark("idle");
  await new Promise(resolve => setTimeout(resolve, 10_000));
  await mark("end");
  const summary = readFileSync(join(dir, "end"), "utf8");
  console.log("Parallel Tests timing (ms, samples)", summary);
  expect(JSON.parse(summary).active.stalls, summary).toBe(0);
}

it("eight concurrent conversations receive their answers", { timeout: 240_000 }, () => parallelReplies(false));
it("eight concurrent conversations receive their answers without a one-second pause", { timeout: 240_000, tags: ["perf-budget"] }, () => parallelReplies(true));
