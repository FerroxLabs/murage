// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Export project (design r4 6.7 g, R10): a new folder "Export <project> <date>" in the project's work folder, one Markdown
// file per thread, memory.md and instructions.md, read as the owner reads them (a line the owner forgot is absent); a second export the same day is "... 2".
// A failure leaves no half export and says so; an export killed half way leaves no folder under its final name, and the next export after a
// restart removes that folder and nothing of the owner's, not even a folder with a look-alike name (a name never proves ours, MAIN :28683). The folder choice is bound to the settings revision the owner saw.
// A caller that is not the owner's desktop or phone never reaches the route (the router answers 404 first), so no row here asks it.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
const NOTE = "The harbour master signs every boat log on Fridays.";
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown, extra: Record<string, string> = headers) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const revision = async (id: string) => (await api("GET", `/api/groups/${id}/project`)).body.settings.revision as number;
const owner = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path'), mod = await import('node:module');
    // the verification engine answers every turn (the Memory drop's intake turn included) with one item, text only
    process.env.FAKE_CLAUDE_REPLIES = JSON.stringify(Array(40).fill(${JSON.stringify(`- ${NOTE}`)}));
    process.env.FAKE_CLAUDE_TEXT_ONLY = '1';
    // export-kill.txt: the server is killed outright as an export opens its second file (instructions.md is already written)
    const open = fs.default.openSync;
    fs.default.openSync = function (file, ...rest) {
      if (String(file).includes('.murage-export-')) fs.default.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'export-opened.txt'), '1');
      if (String(file).includes('.murage-export-') && String(file).endsWith('memory.md') && fs.default.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'export-kill.txt'))) process.kill(process.pid, 'SIGKILL');
      return open.call(this, file, ...rest);
    };
    mod.syncBuiltinESMExports();
    // Exhaust the inline deletion budget and keep the worker at that boundary until the file goes away.
    globalThis.exportPaused = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'export-pending.txt'));
    mod.registerHooks({ load(url, context, next) {
      if (!url.endsWith('/memory/memory-revocation.ts')) return next(url, context);
      const budget = 'const budget: Budget = { rows: Math.max(1, rows), deadline: performance.now() + ms, projections: [] };';
      const text = fs.readFileSync(new URL(url), 'utf8');
      if (!text.includes(budget)) throw new Error('Missing fixture revocation budget');
      const source = text.replace(budget, '$& if (globalThis.exportPaused()) budget.deadline = 0;');
      return { format: 'module-typescript', shortCircuit: true, source };
    }});
    // Compress the fixture's revocation pace window while keeping every real revoke and export barrier.
    const revokeBudget = await import(new URL('server/memory/revoke-budget.ts', 'file://' + process.cwd() + '/').href);
    const paceStart = Date.now();
    revokeBudget.setRevokeBudgetClock(() => paceStart + (Date.now() - paceStart) * 120);
    // export-hold.txt holds N: the export's owner memory read (ownerMemoryList) counts its statements in export-count.txt and, at the Nth
    // (0: none), holds its own turn of the loop until the file is gone, saying so in export-held.txt; any request (a real Forget) runs meanwhile
    const { ioBudget } = await import(new URL('server/io-budget.ts', 'file://' + process.cwd() + '/').href);
    const withSource = ioBudget.withSource.bind(ioBudget);
    ioBudget.withSource = (source, ...rest) => {
      const dir = process.env.MURAGE_DATA_DIR, gate = path.join(dir, 'export-hold.txt'), countFile = path.join(dir, 'export-count.txt'), heldFile = path.join(dir, 'export-held.txt');
      if (source === 'memory.owner-search' && fs.default.existsSync(gate) && !fs.default.existsSync(heldFile)) {
        const count = (fs.default.existsSync(countFile) ? Number(fs.default.readFileSync(countFile, 'utf8')) : 0) + 1;
        fs.default.writeFileSync(countFile, String(count));
        if (count === Number(fs.default.readFileSync(gate, 'utf8'))) {
          const later = globalThis.setImmediate;
          globalThis.setImmediate = (resume, ...args) => {
            globalThis.setImmediate = later;
            fs.default.writeFileSync(heldFile, '1');
            const wait = setInterval(() => { if (!fs.default.existsSync(gate)) { clearInterval(wait); fs.default.rmSync(heldFile); resume(...args); } }, 20);
            return wait;
          };
        }
      }
      return withSource(source, ...rest);
    };
  ` });
  await owner();
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("W-P09-EXPORT: Export writes one file per thread, memory.md and instructions.md as the owner reads them, leaves withheld words out, names a clash and leaves nothing half done", { timeout: 180_000 }, async () => {
  const kept = "Kept line about the north quay", gone = "Forgotten line about the harbour ledger", oldRule = "Old rule about the slipway.", quayRule = "Quay rule from before the forget.";
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Ada", modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
  const ada = made.body.bot.id as string;
  await api("PATCH", `/api/bots/${ada}`, { computer: "off", browser: false, composio: false });
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "export-root-")));
  const created = await api("POST", "/api/projects", { clientId: "harbour", name: "Harbour", purpose: "Run the harbour", mode: "bots", members: [ada], folder });
  expect(created.status, "setup: project").toBe(200);
  const harbour = created.body.group as { id: string; threadId: string };
  expect((await api("POST", `/api/groups/${harbour.id}/tasks`, { title: "Boat log", botId: ada })).status, "setup: Boat log thread").toBe(201);
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status, "setup: memory on").toBe(200);
  // Instructions written before the Forget: the Forget withholds every older brief (project-records.ts currentReadableProjectBrief)
  const page = (await api("GET", `/api/groups/${harbour.id}/project`)).body;
  expect((await api("PATCH", `/api/groups/${harbour.id}/project/brief`, { expectedVersion: page.brief.version, rules: oldRule })).status, "setup: old brief").toBe(200);
  // a second project whose only Instructions are older than the Forget: its export must not carry them
  const quayFolder = realpathSync(mkdtempSync(join(tmpdir(), "export-quay-")));
  const quay = await api("POST", "/api/projects", { clientId: "quay", name: "Quay", purpose: "Run the quay", mode: "bots", members: [ada], folder: quayFolder });
  expect(quay.status, "setup: Quay").toBe(200);
  const quayPage = (await api("GET", `/api/groups/quay/project`)).body;
  expect((await api("PATCH", `/api/groups/quay/project/brief`, { expectedVersion: quayPage.brief.version, rules: quayRule })).status, "setup: Quay brief").toBe(200);
  // two lines in Main; the owner then forgets the second through the real Forget of its message
  for (const [text, sendId] of [[kept, "export-kept-source"], [gone, "export-gone-source"]]) { const sent = await api("POST", `/api/groups/${harbour.id}/messages`, { threadId: harbour.threadId, text, sendId }); expect(sent.status, `setup: ${JSON.stringify(sent.body)}`).toBe(202); }
  let goneId: string | undefined;
  await expect.poll(async () => (goneId = (await api("GET", `/api/threads/${harbour.threadId}/messages?limit=100`)).body?.messages?.find((m: any) => m.role === "user" && m.text === gone)?.id), { timeout: 15_000 }).toBeTruthy();
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${harbour.threadId}:${goneId}` })).status, "setup: forget").toBe(200);
  // new Instructions after the Forget: the page shows no brief, so the owner's save learns the version from the brief route's own 409
  const stale = await api("PATCH", `/api/groups/${harbour.id}/project/brief`, { expectedVersion: 0, rules: "x" });
  expect({ status: stale.status, withheld: JSON.stringify(stale.body).includes(oldRule) }, "setup: brief version").toEqual({ status: 409, withheld: false });
  expect((await api("PATCH", `/api/groups/${harbour.id}/project/brief`, { expectedVersion: stale.body.brief.version, summary: "Harbour work", doneMeans: "All boats logged", rules: "Keep receipts." })).status, "setup: new brief").toBe(200);
  // one memory item through the Memory drop (the project's room scope is made shortly after the project)
  let dropped: Awaited<ReturnType<typeof api>> | undefined;
  await expect.poll(async () => (dropped = await api("POST", `/api/groups/${harbour.id}/project/memory-drop`, { name: "harbour-notes.txt", text: NOTE })).status, { timeout: 30_000 }).not.toBe(403);
  expect({ status: dropped!.status, kept: dropped!.body?.kept }, `setup: memory drop ${JSON.stringify(dropped!.body)}`).toEqual({ status: 200, kept: 1 });

  const quayOut = await api("POST", `/api/groups/quay/project/export`, { workRootIndex: 0, expectedRevision: await revision("quay") });
  const quayFile = join(String(quayOut.body?.path), "instructions.md"), quayText = existsSync(quayFile) ? readFileSync(quayFile, "utf8") : "";
  // a choice the owner did not see: no revision, or one that is not the folders now saved; nothing is written
  const unbound = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0 });
  const staleChoice = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: (await revision(harbour.id)) + 1 });
  const before = readdirSync(folder).sort();
  // the owner's own folder whose name looks like an export's hidden one
  mkdirSync(join(folder, `.murage-export-${harbour.id}.backup`)); writeFileSync(join(folder, `.murage-export-${harbour.id}.backup`, "keep.txt"), "mine");
  const first = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(harbour.id) });
  const second = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(harbour.id) });
  const today = new Date(); const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const name = `Export Harbour ${day}`;
  const read = (dir: string) => existsSync(join(folder, dir)) ? Object.fromEntries(readdirSync(join(folder, dir)).sort().map((file) => [file, readFileSync(join(folder, dir, file), "utf8")])) : {};
  const out = readdirSync(folder).filter(entry => !entry.startsWith(".")).sort();
  const files = read(name), all = JSON.stringify(files);
  const hiddenLeft = () => readdirSync(folder).filter(entry => entry.startsWith(".murage-export-")).length;
  // a failure: every name up to "... 99" is taken, so nothing can be named; nothing is left behind and the answer says so
  for (let n = 3; n <= 99; n++) if (!existsSync(join(folder, `${name} ${n}`))) mkdirSync(join(folder, `${name} ${n}`));
  const full = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(harbour.id) });
  const afterFull = { status: full.status, said: typeof full.body?.reason === "string" || typeof full.body?.error === "string", hidden: hiddenLeft(), entries: readdirSync(folder).length };
  // a kill half way: "... 99" is free again and the server dies with one file written; no folder has the final name
  if (existsSync(join(folder, `${name} 99`))) rmdirSync(join(folder, `${name} 99`));
  writeFileSync(join(fixture.info.dataDir, "export-kill.txt"), "1");
  const killed = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(harbour.id) }).then(answer => answer.status, () => "killed");
  const afterKill = { answer: killed, final: existsSync(join(folder, `${name} 99`)), hidden: hiddenLeft() };
  rmSync(join(fixture.info.dataDir, "export-kill.txt"));
  await fixture.restart(); await owner();
  const again = await api("POST", `/api/groups/${harbour.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(harbour.id) });
  const afterRestart = { status: again.status, path: again.body?.path, hidden: hiddenLeft(), same: JSON.stringify(read(`${name} 99`)) === all,
    backup: existsSync(join(folder, `.murage-export-${harbour.id}.backup`, "keep.txt")) ? readFileSync(join(folder, `.murage-export-${harbour.id}.backup`, "keep.txt"), "utf8") : "gone" };
  expect({
    answers: [unbound.status, staleChoice.status, before.length, first.status, second.status], folders: out, paths: [first.body?.path, second.body?.path],
    files: Object.keys(files), main: files["Main.md"]?.includes(kept) ?? false, boat: files["Boat log.md"]?.startsWith("# Boat log") ?? false,
    memory: files["memory.md"]?.includes(NOTE) ?? false, rules: files["instructions.md"]?.includes("Keep receipts.") ?? false,
    forgotten: all.includes(gone), oldRule: all.includes(oldRule), same: JSON.stringify(read(`${name} 2`)) === all, afterFull, afterKill, afterRestart,
    quay: { status: quayOut.status, withheld: !quayText.includes(quayRule) && quayText === "# Instructions\n\nThis may quote something you asked Murage to forget, so it is not shown.\n" },
  }).toEqual({
    answers: [400, 409, 0, 200, 200], folders: [name, `${name} 2`], paths: [join(folder, name), join(folder, `${name} 2`)],
    files: ["Boat log.md", "Main.md", "instructions.md", "memory.md"], main: true, boat: true, memory: true, rules: true,
    forgotten: false, oldRule: false, same: true, afterFull: { status: 409, said: true, hidden: 1, entries: 100 },
    afterKill: { answer: "killed", final: false, hidden: 2 }, afterRestart: { status: 200, path: join(folder, `${name} 99`), hidden: 1, same: true, backup: "mine" },
    quay: { status: 200, withheld: true },
  });
});

// MAIN :28734 (Astra p3): a Forget that finishes while the export reads memory (the route awaits ownerMemoryList) never reaches the files.
// Each row holds the export inside its memory read, at its first or its last statement, runs the owner's real Forget over HTTP, then lets
// the export go on: a line forgotten meanwhile turns an item already read stale (its source, the checkpoints quoting it), so nothing is
// written. A memory item forgotten at the last statement is dropped by the read itself (a control). The export after the Forgets runs
// before any member turn stamps the forgotten lines, so their absence is the export's own reading of the Forget.
it("W-P09-EXPORT-RACE: a Forget that finishes during the export's memory read leaves no forgotten words in any file", { timeout: 180_000 }, async () => {
  const early = "Dock line forgotten at the first memory read", late = "Dock line forgotten at the last memory read", kept = "Dock line that stays";
  const fact = `\n- ${NOTE} (`;
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Bo", modelSelection: { instanceId: "verification", model } }); expect(made.status, "setup: bot").toBe(201);
  await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "export-dock-")));
  const created = await api("POST", "/api/projects", { clientId: "dock", name: "Dock", purpose: "Run the dock", mode: "bots", members: [made.body.bot.id], folder });
  expect(created.status, "setup: project").toBe(200);
  const dock = created.body.group as { id: string; threadId: string };
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status, "setup: memory on").toBe(200);
  const ids: Record<string, string> = {};
  for (const [text, sendId] of [[early, "dock-early-source"], [kept, "dock-kept-source"], [late, "dock-late-source"]]) {
    const sent = await api("POST", `/api/groups/${dock.id}/messages`, { threadId: dock.threadId, text, sendId }); expect(sent.status, `setup: line ${JSON.stringify(sent.body)}`).toBe(202);
    await expect.poll(async () => (ids[text] = (await api("GET", `/api/threads/${dock.threadId}/messages?limit=100`)).body?.messages?.find((m: any) => m.role === "user" && m.text === text)?.id), { timeout: 15_000 }).toBeTruthy();
  }
  const factIds = async () => ((await api("POST", "/api/memory/action", { action: "list", state: "active", view: "recent" })).body?.records ?? []).filter((r: any) => r.text === NOTE && r.kind === "fact").map((r: any) => String(r.id)) as string[];
  const older = new Set(await factIds());
  let dropped: Awaited<ReturnType<typeof api>> | undefined;
  await expect.poll(async () => (dropped = await api("POST", `/api/groups/${dock.id}/project/memory-drop`, { name: "dock-notes.txt", text: NOTE })).status, { timeout: 30_000 }).not.toBe(403);
  expect({ status: dropped!.status, kept: dropped!.body?.kept }, "setup: memory drop").toEqual({ status: 200, kept: 1 });
  // every line is in memory (its source, the checkpoints quoting it) before the export reads it
  await expect.poll(async () => ((await api("POST", "/api/memory/action", { action: "list", state: "active", view: "recent" })).body?.records ?? []).filter((r: any) => r.kind === "source" && [early, kept, late].includes(r.text)).length, { timeout: 30_000 }).toBe(3);
  const facts = (await factIds()).filter(id => !older.has(id)).map(id => ({ id }));
  expect(facts.length, "setup: one memory item").toBe(1);
  const dir = fixture.info.dataDir, gate = join(dir, "export-hold.txt"), countFile = join(dir, "export-count.txt"), heldFile = join(dir, "export-held.txt");
  const exportOnce = async (at: number, during: () => Promise<number | null>) => {
    const before = new Set(readdirSync(folder)), opened = join(dir, "export-opened.txt");
    rmSync(opened, { force: true });
    rmSync(countFile, { force: true }); writeFileSync(gate, String(at));
    const answer = api("POST", `/api/groups/${dock.id}/project/export`, { workRootIndex: 0, expectedRevision: await revision(dock.id) });
    let reached = false;
    if (at > 0) for (let n = 0; n < 1500 && !(reached = existsSync(heldFile)); n++) await sleep(20);
    const forgot = reached ? await during() : null;
    const out = at > 0 ? (rmSync(gate, { force: true }), await answer) : await answer;
    rmSync(gate, { force: true });
    const added = readdirSync(folder).filter(entry => !before.has(entry));
    const read = (file?: string) => added.flatMap(entry => readdirSync(join(folder, entry)).filter(name => !file || name === file).map(name => readFileSync(join(folder, entry, name), "utf8"))).join("\n");
    // the engine answers every turn with the note's words, so the memory item is looked for as its own memory.md line
    return { reached, forgot, opened: existsSync(opened), status: out.status, added: added.length, text: read(), main: read("Main.md"), memory: read("memory.md"), statements: Number(existsSync(countFile) ? readFileSync(countFile, "utf8") : 0) };
  };
  // held at the last statement: a count-only export first finds how many the read takes now
  const held = async (where: "first" | "last", during: () => Promise<number | null>) => exportOnce(where === "first" ? 1 : (await exportOnce(0, async () => null)).statements, during);
  const forget = (body: object) => async () => (await api("POST", "/api/memory/action", { action: "forget", ...body })).status;
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  onTestFinished(() => db.close());
  const pending = db.prepare(`SELECT 1 FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version
    JOIN memory_sources s ON s.id=e.source_id WHERE r.state='active' AND s.state='deleted' AND s.id=? AND instr(r.text,?)>0`);
  const settled = () => expect.poll(() => db.prepare(`SELECT 1 FROM memory_scope_bindings WHERE subject_id='memory-revocation'
    UNION ALL SELECT 1 FROM memory_revoke_jobs WHERE state='active' LIMIT 1`).get(), { timeout: 30_000 }).toBeUndefined();
  const control = await held("last", async () => null);
  const earlyRow = await held("first", forget({ kind: "source", id: `message:${dock.threadId}:${ids[early]}` }));
  const lateRow = await held("last", forget({ kind: "source", id: `message:${dock.threadId}:${ids[late]}` }));
  // These controls need the earlier source deletions to have finished, even on a busy worker.
  await settled();
  const memoryRow = await held("last", async () => {
    const status = await forget({ kind: "record", id: facts[0].id })();
    await settled();
    return status;
  });
  const after = await exportOnce(0, async () => null);
  expect.soft({
    control: { reached: control.reached, status: control.status, added: control.added, early: control.text.includes(early), late: control.text.includes(late), fact: control.memory.includes(fact) },
    early: { opened: earlyRow.opened, reached: earlyRow.reached, forgot: earlyRow.forgot, status: earlyRow.status, added: earlyRow.added, leaked: earlyRow.text.includes(early) },
    late: { opened: lateRow.opened, reached: lateRow.reached, forgot: lateRow.forgot, status: lateRow.status, added: lateRow.added, leaked: lateRow.text.includes(late) },
    memory: { reached: memoryRow.reached, forgot: memoryRow.forgot, status: memoryRow.status, added: memoryRow.added, leaked: memoryRow.memory.includes(fact) },
    after: { status: after.status, leaked: [early, late].some(text => after.text.includes(text)) || after.memory.includes(fact), kept: after.text.includes(kept) },
    hidden: readdirSync(folder).filter(entry => entry.startsWith(".murage-export-")).length,
  }).toEqual({
    control: { reached: true, status: 200, added: 1, early: true, late: true, fact: true },
    early: { opened: false, reached: true, forgot: 200, status: 409, added: 0, leaked: false },
    late: { opened: false, reached: true, forgot: 200, status: 409, added: 0, leaked: false },
    memory: { reached: true, forgot: 200, status: 200, added: 1, leaked: false },
    after: { status: 200, leaked: false, kept: true },
    hidden: 0,
  });

  // A new line belongs to the final thread read even if no memory record changed.
  const arrived = "Dock line sent while listing memory";
  // 202 accepts the line; it is stored a moment later, so it is in the thread before the held read goes on (else the row races the store)
  const fresh = await held("last", async () => {
    const status = (await api("POST", `/api/groups/${dock.id}/messages`, { threadId: dock.threadId, text: arrived, sendId: "dock-arrived-source" })).status;
    await expect.poll(async () => (await api("GET", `/api/threads/${dock.threadId}/messages?limit=100`)).body?.messages?.some((m: any) => m.role === "user" && m.text === arrived), { timeout: 15_000 }).toBe(true);
    return status;
  });
  expect(fresh.forgot, "send while held").toBe(202);
  expect.soft([fresh.status, fresh.main.includes(arrived)]).toEqual([200, true]);
  expect.soft(control.main).toMatch(/\*\*You\*\*, \d{4}-\d\d-\d\dT[^\n]+Z\n\nDock line forgotten at the first memory read/);
  expect.soft(control.main.indexOf(early)).toBeLessThan(control.main.indexOf(late));
  expect.soft(control.memory).toMatch(/- Dock line that stays \(Dock, \d{4}-\d\d-\d\d\)/);

  // Fill a real second page. Forget the newest item after the first page returned it.
  const scopeId = db.prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?").get(dock.id)?.id;
  const note = (n: number) => `The dock inspection number is ${n}.`;
  let newest: string | undefined;
  for (let n = 1; n <= 51; n++) {
    const saved = await api("POST", "/api/memory/action", { action: "remember", scopeId, text: note(n), actionId: `dock-inspection-${n}` });
    expect(saved.status, "save inspection").toBe(200);
    newest = saved.body.record.id;
  }
  const page = (await api("POST", "/api/memory/action", { action: "list", scopeId, state: "active", view: "recent" })).body;
  expect(page.nextCursor).toBeTruthy();
  expect(page.records.some((r: any) => r.id === newest)).toBe(true);
  const pages = await held("last", forget({ kind: "record", id: newest }));
  await settled();
  const again = await exportOnce(0, async () => null);
  expect.soft({
    forgot: pages.forgot, status: pages.status, added: pages.added, opened: pages.opened, leaked: pages.text.includes(note(51)),
    retry: [again.status, again.memory.includes(note(1)), again.memory.includes(note(50)), again.text.includes(note(51))],
  }).toEqual({ forgot: 200, status: 409, added: 0, opened: false, leaked: false, retry: [200, true, true, false] });

  // The committed source Forget can precede deletion of the active records quoting it.
  const pause = join(dir, "export-pending.txt"), source = `message:${dock.threadId}:${ids[kept]}`;
  writeFileSync(pause, "1");
  try {
    const during = await held("last", forget({ kind: "source", id: source }));
    const retry = await exportOnce(0, async () => null);
    expect(during.forgot, "source Forget committed").toBe(200);
    expect(pending.get(source, kept), "deferred deletion still owed").toBeTruthy();
    expect.soft([during, retry].map(row => ({ status: row.status, added: row.added, opened: row.opened, leaked: row.text.includes(kept) })))
      .toEqual(Array(2).fill({ status: 409, added: 0, opened: false, leaked: false }));
  } finally {
    rmSync(pause, { force: true });
  }
  await fixture.restart(); await owner();
  await settled();
  const drained = await exportOnce(0, async () => null);
  expect.soft([drained.status, drained.text.includes(kept), drained.memory.includes(note(1))]).toEqual([200, false, true]);
});
