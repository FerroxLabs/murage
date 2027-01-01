// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const bot = { id: "garden", name: "Garden", threadId: "main", tasks: [{ threadId: "main", title: "Main", createdAt: 1, resumeCursors: {} }] };
const messages = "/api/threads/main/messages";
const notice = "[transcript] Forget notices unavailable";

async function folder(instrumentationSource: string, count = 1) {
  const tasks = count === 1 ? bot.tasks : [...bot.tasks, { ...bot.tasks[0], threadId: "test" }];
  const fixture = await launchVerificationServer(process.env, undefined, { seedFiles: { "bots.json": JSON.stringify([{ ...bot, tasks }]) }, instrumentationSource });
  onTestFinished(() => fixture.close());
  await fixture.stop();
  const file = join(fixture.info.dataDir, "messages.db");
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES ('main',?,?,'bot','text',?,?)");
    for (let n = 1; n <= count; n++) {
      const row = { id: `reply-${n}`, at: n, parentId: n === 1 ? null : `reply-${n - 1}`, role: "bot", kind: "text", text: `Kettle number ${n}` };
      insert.run(row.id, n, row.text, JSON.stringify(row));
    }
    db.prepare("INSERT OR REPLACE INTO thread_state(thread_id,active_leaf_id) VALUES('main',?)").run(`reply-${count}`);
    if (count > 1) db.exec(`
      INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT 'test',id,at,role,kind,text,json FROM messages WHERE thread_id='main';
      INSERT INTO thread_state(thread_id,active_leaf_id) SELECT 'test',active_leaf_id FROM thread_state WHERE thread_id='main';
      INSERT INTO memory_thread_no VALUES('main',1),('test',2);
      INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn)
        SELECT no,at*2,id,at*2-1 FROM messages JOIN memory_thread_no USING(thread_id);
      INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason)
        SELECT 'test',at*2-1,at*2,at,'forget' FROM messages WHERE thread_id='test' AND at%10=0;`);
    db.exec("COMMIT");
  } finally { db.close(); }
  await fixture.restart();
  const { url, dataDir, logPath } = fixture.info;
  const secret = (await (await fetch(url + "/api/desktop-secret")).json() as { secret: string }).secret;
  const read = async (path: string) => {
    const response = await fetch(url + path, { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
    return { status: response.status, body: await response.json() as any };
  };
  return { file, dataDir, read, log: () => readFileSync(logPath, "utf8") };
}

async function opens({ read, log }: Awaited<ReturnType<typeof folder>>) {
  const page = await read(messages + "?view=switch&limit=100");
  expect.soft([page.status, page.body.messages?.map((row: any) => [row.text, row.withheldFromBots])]).toEqual([200, [["Kettle number 1", undefined]]]);
  const refresh = await read(messages + "?view=forgotten&id=reply-1");
  expect.soft([refresh.status, refresh.body.forgotten]).toEqual([200, []]);
  expect.soft(log().split("\n").filter(line => line.includes("[transcript]"))).toEqual([notice]);
}

it.each([[13, "v13-1018-fresh"], [11, "v11-int-103"]] as const)("opens format %i after a full disk interrupts migration", async (version, name) => {
  const home = await folder(`
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { gunzipSync } from "node:zlib";
    import { registerHooks } from "node:module";
    const file = process.env.MURAGE_DATA_DIR + "/messages.db";
    if (!existsSync(file)) writeFileSync(file, gunzipSync(readFileSync(${JSON.stringify(join(process.cwd(), "server/memory/testdata", name + ".db.gz"))})));
    registerHooks({ load(url, context, next) {
      if (!url.endsWith("/server/database.ts")) return next(url, context);
      const source = readFileSync(new URL(url), "utf8");
      const call = 'migrateMemorySchema(db, neverFinished ? "active" : "off", {';
      return { format: "module-typescript", shortCircuit: true,
        source: source.replace(call, 'throw Object.assign(new Error("full"), { errcode: 13 }); ' + call) };
    } });
  `);
  const db = new DatabaseSync(home.file, { readOnly: true });
  try { expect(db.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(version); }
  finally { db.close(); }
  expect(home.log()).toContain("memory set aside: could not open memory (LOW_DISK)");
  await opens(home);
});

// Memory normally shares messages.db. Put only its point table in a separate file so a real exclusive lock leaves chats readable.
it.each(["missing", "locked", "broken"])("opens with a %s memory file", async fault => {
  const home = await folder(`
    import { channel } from "node:diagnostics_channel";
    import { database } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)};
    import { existsSync } from "node:fs";
    const file = process.env.MURAGE_DATA_DIR + "/points.db";
    channel("http.server.request.start").subscribe(({ request }) => {
      if (request.url !== "/api/health?points") return;
      const db = database();
      if (existsSync(file)) db.prepare("ATTACH ? AS marks").run(file);
      db.exec("CREATE TEMP VIEW memory_deny_point AS SELECT * FROM marks.memory_deny_point");
    });
  `);
  const file = join(home.dataDir, "points.db");
  const db = fault === "missing" ? undefined : new DatabaseSync(file);
  try {
    db?.exec("CREATE TABLE memory_deny_point(thread_id TEXT, lsn INTEGER, reason TEXT)");
    expect((await home.read("/api/health?points")).status).toBe(200);
    if (fault === "locked") db!.exec("BEGIN EXCLUSIVE");
    if (fault === "broken") {
      const bytes = readFileSync(file);
      bytes.fill(0xa5, bytes.readUInt16BE(16));
      writeFileSync(file, bytes);
    }
    await opens(home);
    if (fault === "missing") expect(existsSync(file)).toBe(false);
  } finally { db?.close(); }
});

it("opens 5000 replies with 500 Forget ranges at ordinary page speed", async () => {
  const { read } = await folder("", 5000);
  for (const expected of [100, 5000]) {
    const times: number[][] = [[], []];
    const differences: number[] = [];
    for (let round = 0; round < 9; round++) {
      for (let end = 5000; end > 5000 - expected; end -= 200) {
        const suffix = expected === 100 ? "view=switch&limit=100" : "limit=200" + (end === 5000 ? "" : `&before=reply-${end + 1}`);
        const size = Math.min(expected, 200);
        for (const marked of round % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now();
          const { status, body } = await read(`/api/threads/${marked ? "test" : "main"}/messages?${suffix}`);
          if (round) times[marked].push(performance.now() - start);
          expect(status).toBe(200);
          expect(body.messages).toHaveLength(size);
          expect(body.messages.filter((row: any) => row.withheldFromBots === "forgotten").map((row: any) => row.id))
            .toEqual(Array.from({ length: marked * size / 10 }, (_, n) => `reply-${end - size + (n + 1) * 10}`));
        }
        if (round) differences.push(times[1].at(-1)! - times[0].at(-1)!);
      }
    }
    const median = (values: number[]) => values.sort((a, b) => a - b)[values.length / 2];
    console.log("5000 replies, rows read, median page ms with 0 and 500 ranges, paired difference", expected, ...times.map(median), median(differences));
    expect(median(differences) * Math.ceil(expected / 200)).toBeLessThan(16);
  }
});
