import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { launchMemoryVerificationServer } from "./testing/memory-verification-fixture.ts";

const modelDir = process.env.MEMSEARCH_MODEL_DIR;
const hasModel = Boolean(modelDir && existsSync(join(modelDir, "onnx", "model_quantized.onnx")));
const probe = "Recalling the brass lanterns fixture";
const words = {
  control: "Brass lanterns rest on a person line.",
  forgotten: "Brass lanterns rest on a forgotten owner line.",
  generated: "Brass lanterns rest on a plain bot reply.",
  withheld: "Brass lanterns rest on an answer derived from the forgotten line.",
};
type Line = { id: string; role: string; text?: string };

it.runIf(hasModel && process.platform !== "win32")("W7 room recall judges same-thread evidence by its stored role", async () => {
  const marker = "W7_ANSWER_SOURCE";
  const replyMarker = "W7_ANSWER_FROM_SOURCE";
  const fixture = await launchMemoryVerificationServer(process.env, undefined, {
    dumpLog: true,
    env: { MURAGE_MEMORY_MODEL_DIR: modelDir! },
    instrumentationSource: `
      process.env.FAKE_CLAUDE_MENTION_MARKER = ${JSON.stringify(marker)};
      process.env.FAKE_CLAUDE_MENTION_REPLY = ${JSON.stringify(replyMarker)};
      await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/idle-load-preload.mjs")).href)});
    `,
  });
  const url = fixture.info.url;
  try {
    const { secret } = await (await fetch(url + "/api/desktop-secret")).json() as { secret: string };
    const owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const api = async (method: string, route: string, body?: unknown, proven = true) => {
      const res = await fetch(url + route, {
        method, headers: { "content-type": "application/json", ...(proven ? owner : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await res.json() as any;
      expect(res.ok, method + " " + route).toBe(true);
      return result;
    };
    const model = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    const { bot } = await api("POST", "/api/bots", { name: "Bramble", modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const { group } = await api("POST", "/api/groups", { name: "Bramble room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } });
    const thread: string = group.threadId;
    const send = (text: string, proven = true) => api("POST", `/api/groups/${group.id}/messages`, { text }, proven);
    const lines = async () => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages as Line[];
    const idle = async () => {
      const state = await api("GET", "/api/bots?messages=0");
      return !state.bots.some((row: any) => row.busy) && !state.groups.some((row: any) => row.busyBotId || row.working);
    };
    const line = async (look: (message: Line) => boolean, label: string) => {
      await expect.poll(async () => (await lines()).some(look), { timeout: 85_000, message: label }).toBe(true);
      return (await lines()).find(look)!;
    };
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=10000");
      const captured = db.prepare(`SELECT s.id,s.scope_id,s.revision,json_extract(v.payload,'$.text') AS text
        FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
        WHERE s.thread_id=? AND s.message_id=?`);
      await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
      await send("@Bramble Please answer briefly.");
      const generated = await line(m => m.role === "bot" && !!m.text?.trim(), "the ordinary bot answer exists");
      await expect.poll(idle, { timeout: 85_000 }).toBe(true);
      await send(`@Bramble ${marker} is an owner fixture line.`);
      const forgotten = await line(m => m.role === "user" && !!m.text?.includes(marker), "the owner line exists");
      const withheld = await line(m => m.role === "bot" && !!m.text?.includes(replyMarker), "the owner sees the completed reply before Forget");
      await expect.poll(idle, { timeout: 85_000 }).toBe(true);
      for (let n = 0; n < 32; n++) await send(`W7 filler line ${n}`, n !== 0);
      const control = await line(m => m.role === "user" && m.text === "W7 filler line 1", "the person line exists");
      const evidence = { control, forgotten, generated, withheld };
      for (const key of Object.keys(evidence) as Array<keyof typeof evidence>) {
        const { id } = evidence[key];
        await expect.poll(() => Boolean(captured.get(thread, id)), { timeout: 60_000, message: `captured ${key}` }).toBe(true);
        const source = captured.get(thread, id)!;
        const record = `fixture-w7-${key}`;
        db.prepare("INSERT INTO memory_records VALUES(?,1,?,'constraint',?,'owner-statement','active',1,1,NULL,NULL,1)").run(record, source.scope_id, words[key]);
        db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,0,?)").run(record, source.id, source.revision, Buffer.byteLength(String(source.text)));
        db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)").run(record);
      }
      await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${thread}:${forgotten.id}` });
    } finally { db.close(); }
    const dumps = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n") : [];
    const from = dumps().length;
    await send(`@Bramble ${probe}: what rests where?`, false);
    await expect.poll(idle, { timeout: 85_000, message: "the recall turn ends" }).toBe(true);
    const prompts = dumps().slice(from).map(value => JSON.parse(value)).map(entry => JSON.stringify([entry.prompt, entry.systemPrompt])).filter(text => text.includes(probe));
    expect(prompts.length, "the non-owner recall turn reached the engine").toBeGreaterThan(0);
    const bytes = prompts.join("\n");
    expect.soft(bytes, "the note based on the visible person line reaches the non-owner turn").toContain(words.control);
    expect.soft(bytes, "an owner's forgotten line stays out of non-owner recall").not.toContain(words.forgotten);
    expect.soft(bytes, "a plain generated line stays out of non-owner recall").not.toContain(words.generated);
    expect.soft(bytes, "the answer derived from the forgotten line stays out of the replay").not.toContain(replyMarker);
    expect.soft(bytes, "the note derived from that answer stays out of non-owner recall").not.toContain(words.withheld);
  } finally { await fixture.close(); }
}, 300_000);
