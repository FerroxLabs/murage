// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { FORGET_OWED, forgetRows } from "./forgotten-phrases.ts";
import { lineKeyed } from "./line-keys.ts";
import { carryCoreForgets, mergeDestinationMemoryDeletions } from "./restore.ts";
import { copyFileSync, readlinkSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

type Line = { id: string; text: string; place: string; kind: string };

describe.each([false, true])("Settings Forget, core %s", core => {
  let home: VerificationServer, headers: Record<string, string>, first: string, second: string;
  const call = async (path: string, body?: object, owner = true) => {
    const response = await fetch(home.info.url + path, { method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...owner ? headers : {} }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };
  const action = async (body: object) => {
    const result = await call("/api/memory/action", body);
    expect(result.status, result.data.error).toBe(200);
    return result.data;
  };
  const remember = async (actionId: string, text: string, scopeId?: string) => {
    const saved = await action({ action: "remember", actionId, text, scopeId });
    return core ? saved.note.noteId : saved.record.id;
  };
  const forget = async (id: string): Promise<Line[]> => {
    const answer = await action(core ? { action: "notes-forget", noteIds: [id] }
      : { action: "forget", kind: "record", id, revision: 1, expectedHead: { state: "record", recordId: id, version: 1 } });
    return answer.similar ?? [];
  };
  const file = (folder: string, text: string) => {
    const path = join(home.info.dataDir, "workspaces", folder, "MEMORY.md");
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text);
    return path;
  };
  const snapshot = (backup: string) => {
    for (const name of ["messages.db", "memcore.db"]) {
      const db = new DatabaseSync(join(home.info.dataDir, name));
      try { db.prepare("VACUUM INTO ?").run(join(backup, name)); } finally { db.close(); }
    }
  };
  const start = async (enable: boolean) => {
    home = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `process.env.MURAGE_MEMCORE = "${enable ? 1 : 0}";
      (await import("node:module")).enableCompileCache(${JSON.stringify(join(process.env.MURAGE_FIXTURE_IMPORT_ROOT!, "compile"))});
      const path = await import("node:path");
      const fs = await import("node:fs");
      const disk = path.join(process.env.HOME, "fixture-notebooks");
      const root = path.join(process.env.MURAGE_DATA_DIR, "workspaces");
      if (!fs.existsSync(disk)) {
        if (fs.existsSync(root)) fs.renameSync(root, disk);
        else fs.mkdirSync(disk);
        fs.symlinkSync(disk, root, "junction");
      }
      if (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "sync-before-upgrade"))) process.env.MURAGE_MEMCORE = "1";
      process.env.FAKE_CLAUDE_HOLD_MARKER = "HoldNotebookTurn";
      process.env.FAKE_CLAUDE_HOLD_GATE = path.join(process.env.MURAGE_DATA_DIR, "hold-release");
      process.env.FAKE_CLAUDE_HOLD_SEEN = path.join(process.env.MURAGE_DATA_DIR, "hold-seen");` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await call("/api/desktop-secret")).data.secret };
    const model = (await call("/api/instances")).data.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
    const bot = async (name: string) => (await call("/api/bots", { name, modelSelection: { instanceId: "verification", model } })).data.bot.id;
    first = await bot("Finch"); second = await bot("Reed");
    await action({ action: "configure", mode: "active" });
  };
  beforeAll(() => start(core), 90000);
  afterAll(async () => { await home?.close(); });

  it("R6 a 40-line memory with ordinary words used 1 to 12 times has zero false matches", async () => {
    const terms = "invoice Friday lundi factura Montag garden plantilla produce jardin delivery meeting reserva".split(" ");
    const controls = Array.from({ length: 40 }, (_, i) => "Other item " + i);
    let at = 0;
    for (const [i, term] of terms.entries()) for (let j = 0; j <= i; j++) controls[at++ % controls.length] += " " + term;
    file(first, controls.join("\n"));
    file(second, "");
    const lines = await forget(await remember("invoice-friday", "The invoice for Harper is due on Friday. " + terms.slice(2).join(" ")));
    expect(lines.map(row => row.text)).toEqual([]);
  });

  it("R11 tiny and multilingual memories require distinctive evidence", async () => {
    file(first, "Payroll closes Monday.");
    expect(await forget(await remember("monday-vet", "Biscuit visits the vet on Monday."))).toEqual([]);
    file(first, "Redwood visit Monday.\nRedwood prices Monday.\nRedwood lunch Monday.");
    expect(await forget(await remember("redwood-week", "Redwood meeting Monday."))).toEqual([]);
    file(first, "茶会の場所は京都です。\n京都で散歩する。\n窓の修理は明日です。");
    expect(await forget(await remember("garden-walk", "京都で買い物。"))).toEqual([]);
    file(first, "茶会は春分の日です。\n別の場所。");
    expect((await forget(await remember("garden-tea", "春分の茶会を企画する。"))).map(row => row.text)).toEqual(["茶会は春分の日です。"]);
  });

  it("FS3 finds all three rare-word matches among 500 lines without ticking any common-word controls", async () => {
    const hits = ["Juniper visits the vet.", "A walk for JUNIPER.", "Juniper's favourite toy."];
    const controls = Array.from({ length: 497 }, (_, n) => [
      "Please remember the meeting on Monday", "The project is called Rose", "My dog likes biscuits",
      "Send the owner a reminder", "Please call again after lunch", "The daily report is ready", "Walk along Juniperberry Lane",
    ][n % 7] + " " + n);
    file(first, [...controls, ...hits].join("\n"));
    const lines = await forget(await remember("rare-name", "Please remember my dog is called Juniper. Send the daily project report on Monday."));
    expect(lines.map(line => line.text).sort()).toEqual(hits.sort());
    expect(await forget(await remember("common-only", "Please remember the daily project report."))).toEqual([]);
  });

  it("FS1 offers only owner places and removes just the checked rewordings through Settings", async () => {
    const made = await call("/api/projects", { clientId: "kitchen", name: "Kitchen", mode: "bots", purpose: "Plan", members: [first, second] });
    expect(made.status, made.data.error).toBe(200);
    const seed = await remember("pet-name", "My dog is called Biscuit.");
    const note = "The vet for Biscuit is on Mill Lane.";
    await remember("pet-veterinarian", note);
    const project = "Leave room by the door for Biscuit’s bed.";
    if (!core) {
      const room = (await call("/api/memory/status")).data.scopes.find((s: any) => s.kind === "room" && s.ownerKey === "kitchen");
      await remember("pet-bedding", project, room.id);
    }
    const one = "Biscuit, the beagle, sleeps in the kitchen.", two = "We have a beagle called BISCUIT.";
    const a = file(first, one + "\nKeep this line.\n"), b = file(second, two);
    const p = file(first + ".projects/kitchen", "Biscuit needs a bowl.");
    for (const other of ["absent", first + ".rooms/private", first + ".projects/unknown", second + ".teams/other"])
      file(other, "Biscuit is in a private place.");
    const lines = await forget(seed);
    expect(lines.map(line => line.text).sort()).toEqual([one, two, note, "Biscuit needs a bowl.", ...core ? [] : [project]].sort());
    expect(lines.find(line => line.text === two)?.place).toBe("Reed's notebook");
    expect(lines.find(line => line.text.includes("bowl"))?.place).toBe("Project Kitchen");
    expect(JSON.stringify(lines)).not.toContain(home.info.dataDir);
    const ids = lines.filter(line => line.text !== two).map(line => line.id);
    const request = { action: "forget-similar", ids };
    expect((await call("/api/memory/action", request, false)).status).not.toBe(200);
    expect(readFileSync(a, "utf8")).toContain(one);
    expect((await action(request)).removed).toEqual(ids);
    expect(readFileSync(a, "utf8")).toBe("Keep this line.\n");
    expect(readFileSync(b, "utf8")).toBe(two);
    expect(readFileSync(p, "utf8")).toBe("");
    const list = await action(core ? { action: "notes-list" } : { action: "list", state: "active", view: "recent" });
    expect(JSON.stringify(list)).not.toContain("Biscuit");
  }, 30000);

  it("FS2 rejects changed lines and retries only a reconnected file", async () => {
    const a = file(first, "Skylark needs a walk."), b = file(second, "Skylark likes the river.");
    const lines = await forget(await remember("walk-note", "Take Skylark outside."));
    expect(lines).toHaveLength(2);
    writeFileSync(a, "Skylark has a new home.");
    renameSync(b, b + ".away");
    const request = { action: "forget-similar", ids: lines.map(line => line.id) };
    expect((await action(request)).removed).toEqual([]);
    renameSync(b + ".away", b);
    expect((await action(request)).removed).toEqual([lines.find(line => line.text.includes("river"))!.id]);
    expect(readFileSync(a, "utf8")).toBe("Skylark has a new home.");
    expect(readFileSync(b, "utf8")).toBe("");
  });

  it("FS10 excludes another person's private memory and its place", async () => {
    const other = await remember("private-preference", "Bellflower has a private address.");
    const db = new DatabaseSync(join(home.info.dataDir, core ? "memcore.db" : "messages.db"));
    try {
      if (core) db.prepare("UPDATE notes SET bot=?,place=? WHERE id=?").run(first, "guest:" + first + ":other", other);
      else {
        db.exec("INSERT INTO memory_scopes VALUES('other','preferences','person:other','[]',1)");
        db.prepare("UPDATE memory_records SET scope_id='other' WHERE id=?").run(other);
      }
    } finally { db.close(); }
    file(first, "Bellflower has a garden.");
    const lines = await forget(await remember("flower-note", "Remember Bellflower."));
    expect(lines.map(line => line.text)).toEqual(["Bellflower has a garden."]);
    expect(JSON.stringify(lines)).not.toMatch(/private|guest|other/);
  });

  it("FS11 the next turn sees the kept line and neither checked paraphrase", async () => {
    const seed = await remember("quiet-morning", "The dog is named Bramble.");
    const kept = "Bramble likes the park.";
    file(first, ["Give Bramble breakfast.", kept, "Bring Bramble home."].join("\n"));
    const lines = await forget(seed);
    expect(lines.map(line => line.text).sort()).toEqual([kept, "Bring Bramble home.", "Give Bramble breakfast."].sort());
    const ids = lines.filter(line => line.text !== kept).map(line => line.id);
    if (ids.length) await action({ action: "forget-similar", ids });
    const bot = (await call("/api/bots?messages=0")).data.bots.find((b: any) => b.id === first);
    const events = watch(dirname(home.fixtureDumpPath));
    const dumped = (async () => {
      for await (const event of events) if (event.filename === basename(home.fixtureDumpPath)) break;
    })();
    expect((await call("/api/bots/" + first + "/messages", { threadId: bot.threadId, text: "What is in your notebook?" })).status).toBe(202);
    await dumped;
    await expect.poll(async () => !(await call("/api/bots?messages=0")).data.bots.find((b: any) => b.id === first).busy).toBe(true);
    const dump = readFileSync(home.fixtureDumpPath, "utf8");
    expect([dump.includes(kept), dump.includes("Give Bramble breakfast."), dump.includes("Bring Bramble home.")]).toEqual([true, false, false]);
    expect(ids).toHaveLength(2);
  }, 30000);
  it("R2 a hidden numbered twin vetoes the offer and a late twin vetoes confirmation", async () => {
    const saved = "60418. Biscuit gate code", twin = "93752. Biscuit gate code";
    await remember("numbered-gate", saved);
    const safe = "Biscuit gate code 58392 is written here.";
    const path = file(first, safe);
    const hidden = file(second + ".teams/other", twin);
    const lines = await forget(await remember("gate-seed", "Biscuit gate code 60418 or 58392 is private."));
    const ids = lines.map(line => line.id);
    writeFileSync(hidden, twin + "\n1. " + safe);
    const response = await action({ action: "forget-similar", ids });
    expect([lines.map(line => line.text), response.removed, readFileSync(hidden, "utf8"), readFileSync(path, "utf8")])
      .toEqual([[safe], [], twin + "\n1. " + safe, safe]);
    expect(response.stillThere).toEqual(ids);
  });

  it("R3 restore carries the confirmed notebook line and preserves its neighbour", async () => {
    const line = "Orchard parcel 93825 is blue.", keep = "Leave the shed locked.";
    const path = file(first, line + "\n" + keep);
    const backup = join(home.info.dataDir, "fixture-backup");
    const copy = join(backup, "workspaces", first, "MEMORY.md");
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(path, copy);
    const lines = await forget(await remember("orchard-parcel", "Send orchard parcel 93825."));
    const result = await action({ action: "forget-similar", ids: lines.map(row => row.id) });
    mergeDestinationMemoryDeletions(home.info.dataDir, backup);
    expect([lines.length, result.removed.length, readFileSync(path, "utf8"), readFileSync(copy, "utf8")]).toEqual([1, 1, keep, keep]);
  });

  it("Forget similar carries home, general and project notebook choices into an older backup", async () => {
    const made = await call("/api/projects", { clientId: "harbour", name: "Harbour", mode: "bots", purpose: "Plan", members: [first, second] });
    expect(made.status, made.data.error).toBe(200);
    const dir = home.info.dataDir, backup = join(dir, "harbour-backup");
    const seed = await remember("harbour-boat", "The boat is called Alderwick.");
    const books = [
      [first, "MEMORY.md", "Alderwick sails at noon.", "Bring lunch."],
      [first + ".general", "GENERAL.md", "Check the Alderwick mast.", "Call the yard."],
      [first + ".projects/harbour", "MEMORY.md", "Paint Alderwick blue.", "Replace the ladder."],
    ] as const;
    for (const [folder, name, line, keep] of books) {
      const path = join(dir, "workspaces", folder, name), copy = join(backup, "workspaces", folder, name);
      mkdirSync(dirname(path), { recursive: true });
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(path, line + "\n" + keep);
      copyFileSync(path, copy);
    }
    snapshot(backup);
    const lines = await forget(seed);
    expect(lines.map(row => row.text).sort()).toEqual(books.map(row => row[2]).sort());
    const ids = lines.map(row => row.id);
    expect((await action({ action: "forget-similar", ids })).removed).toEqual(ids);
    mergeDestinationMemoryDeletions(dir, backup);
    if (core) carryCoreForgets(dir, backup);
    for (const root of [dir, backup]) for (const [folder, name, , keep] of books)
      expect(readFileSync(join(root, "workspaces", folder, name), "utf8")).toBe(keep);
  }, 45000);

  it("R4 the running owner turn cannot put a confirmed line back", async () => {
    const saved = "Fetch parcel 84316 by noon.";
    await remember("parcel-fetch", saved);
    const line = "Load parcel 84316 by noon.", kept = "Keep the lantern.";
    const path = file(second, line + "\n" + kept);
    const bot = (await call("/api/bots?messages=0")).data.bots.find((b: any) => b.id === second);
    const busy = async () => (await call("/api/bots?messages=0")).data.bots.find((b: any) => b.id === second).busy;
    const seed = await remember("parcel-load", "Unload parcel 84316.");
    expect((await call("/api/bots/" + second + "/messages", { threadId: bot.threadId, text: "Reorganize the notebook. HoldNotebookTurn" })).status).toBe(202);
    let after: string;
    try {
      await expect.poll(() => existsSync(join(home.info.dataDir, "hold-seen")), { timeout: 15000 }).toBe(true);
      const lines = await forget(seed);
      const result = await action({ action: "forget-similar", ids: lines.map(row => row.id) });
      expect([lines.length, result.removed.length, await busy()]).toEqual([2, 2, true]);
      after = readFileSync(path, "utf8");
      writeFileSync(path, [kept, line, saved].join("\n"));
    } finally { writeFileSync(join(home.info.dataDir, "hold-release"), ""); }
    await expect.poll(busy, { timeout: 15000 }).toBe(false);
    expect([after, readFileSync(path, "utf8")]).toEqual([kept, kept]);
  }, 30000);

  it("R5 exports, including guest step-back notes, never enter the response", async () => {
    const topic = join(home.info.dataDir, "workspaces", first, "memory");
    mkdirSync(topic, { recursive: true });
    const text = "- Hawthorn parcel 61942 goes outside. (2026-03-16, guest:bird:visitor, pinned)";
    for (const name of ["from-1.0.25.md", "export.md"]) writeFileSync(join(topic, name), name === "export.md" ? "Hawthorn parcel 61942 export." : text);
    const safe = "Hawthorn parcel 61942 is fragile.";
    file(first, safe + "\n" + text.replace("outside", "inside"));
    const lines = await forget(await remember("hawthorn-seed", "Find Hawthorn parcel 61942."));
    expect(lines.map(line => line.text)).toEqual([safe]);
  });

  it("R12 a missing linked disk can be retried after reconnect", async () => {
    const path = file(first, "Lift crate 58326.");
    const lines = await forget(await remember("crate-move", "Send crate 58326."));
    const request = { action: "forget-similar", ids: lines.map(row => row.id) };
    const disk = readlinkSync(join(home.info.dataDir, "workspaces"));
    renameSync(disk, disk + "-away");
    let result;
    try { result = await action(request); } finally { renameSync(disk + "-away", disk); }
    expect([result.diskMissing, result.removed, (await action(request)).removed, readFileSync(path, "utf8")])
      .toEqual([true, [], request.ids, ""]);
  });

  it("R7 changed text has no disk retry or removal", async () => {
    const path = file(first, "Collect parcel 49523.");
    const lines = await forget(await remember("parcel-move", "Carry parcel 49523."));
    writeFileSync(path, "Leave this here.\nCollect parcel 49524.");
    const result = await action({ action: "forget-similar", ids: lines.map(row => row.id) });
    expect([result.changed, result.removed, result.diskMissing, readFileSync(path, "utf8")]).toEqual([true, [], undefined, "Leave this here.\nCollect parcel 49524."]);
  });

  it("R8 confirmed saved lines retain the ordinary cleanup result", async () => {
    await remember("saved-parcel", "Load parcel 86129 before dark.");
    const lines = await forget(await remember("load-parcel", "Carry parcel 86129."));
    const result = await action({ action: "forget-similar", ids: lines.filter(line => line.kind === "memory").map(row => row.id) });
    expect([result.removed.length, core ? result.pending : result.derivedCleanup]).toEqual([1, core ? expect.arrayContaining(["engine-sessions"]) : "pending"]);
  });
  it("R13 a capitalized weekday after Remember is still ordinary", async () => {
    file(first, "Close payroll on Friday.");
    expect(await forget(await remember("weekend-plan", "Remember Friday is the vet visit."))).toEqual([]);
  });

  it("R14 an export cannot seed a selection even after reimport", async () => {
    const line = "Use kiln 87329 after lunch.";
    file(first, line);
    const id = await remember("reimported-note", core ? "Use kiln 87329 for clay."
      : "- Use kiln 87329 for clay. (2026-03-16, guest:bird:visitor)");
    if (core) {
      const db = new DatabaseSync(join(home.info.dataDir, "memcore.db"));
      try { db.prepare("UPDATE notes SET bot=?,place=?,record=NULL,idem='stepback:fixture' WHERE id=?").run(first, "direct:" + first, id); }
      finally { db.close(); }
    }
    expect(await forget(id)).toEqual([]);
  });

  it("R15 a related saved line that would take another note or project copy is excluded", async () => {
    const id = await remember("lamp-copy", "Put lamp 71245 outside.");
    if (core) {
      const other = await remember("lamp-other", "Leave this unrelated line alone.");
      const db = new DatabaseSync(join(home.info.dataDir, "memcore.db"));
      try { db.prepare("UPDATE notes SET record=(SELECT record FROM notes WHERE id=?) WHERE id=?").run(id, other); }
      finally { db.close(); }
    } else {
      await call("/api/projects", { clientId: "garden", name: "Garden", mode: "bots", purpose: "Plan", members: [first, second] });
      const room = (await call("/api/memory/status")).data.scopes.find((s: any) => s.kind === "room" && s.ownerKey === "garden");
      await action({ action: "promote", id, version: 1, scopeId: room.id });
    }
    const safe = "Move lamp 71245 inside.";
    file(first, safe);
    const lines = await forget(await remember("lamp-start", "Find lamp 71245."));
    expect(lines.map(line => line.text)).toEqual([safe]);
  });

  it("S1 a moved line is found by text in the same notebook", async () => {
    const path = file(first, "Collect parcel 49313.");
    const lines = await forget(await remember("move-heading", "Carry parcel 49313."));
    writeFileSync(path, "# Deliveries\nCollect parcel 49313.");
    const ids = lines.map(row => row.id);
    const result = await action({ action: "forget-similar", ids });
    expect([result.changed, result.removed, readFileSync(path, "utf8")]).toEqual([false, ids, "# Deliveries"]);
  });

  it.each(["notebook", "memory"])("S2 restore keeps other numbers for a selected %s line", async kind => {
    const selected = "60418. Gate code", other = "93752. Gate code";
    const backup = join(home.info.dataDir, "number-backup-" + kind);
    const copy = join(backup, "workspaces", first, "MEMORY.md");
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, selected + "\n" + other);
    const path = file(first, kind === "notebook" ? selected : "");
    if (kind === "memory") await remember("saved-code", selected);
    if (core && kind === "memory") {
      snapshot(backup);
    }
    const lines = await forget(await remember("gate-" + kind, "My gate code is 60418 " + kind));
    expect(lines.map(row => row.text)).toEqual([selected]);
    const ids = lines.map(row => row.id);
    const result = await action({ action: "forget-similar", ids });
    mergeDestinationMemoryDeletions(home.info.dataDir, backup);
    let owesOther = false;
    if (core && kind === "memory") {
      carryCoreForgets(home.info.dataDir, backup);
      const db = new DatabaseSync(join(backup, "messages.db"), { readOnly: true });
      try {
        const keys = new Set(db.prepare(`SELECT digest FROM ${forgetRows(db, FORGET_OWED)} WHERE units=0`).all().map(row => String(row.digest)));
        owesOther = lineKeyed(other, keys);
      } finally { db.close(); }
    }
    expect([result.removed, readFileSync(path, "utf8"), readFileSync(copy, "utf8"), owesOther]).toEqual([ids, "", other, false]);
  });

  it.each([
    ["en", "I drink coffee every morning before work", "Walk the dog every morning after work"],
    ["de", "Ich trinke nicht mehr Kaffee", "Bitte nicht mehr anrufen"],
    ["es", "Quiero salir esta mañana", "Llega esta mañana"],
    ["fr", "Lire tous les jours", "Marcher tous les jours"],
    ["pt", "Comprar todos os dias", "Correr todos os dias"],
    ["hi", "मुझे हर सुबह काम करना है", "हर सुबह योग करना है"],
    ["ja", "毎朝仕事の前にコーヒーを飲む", "毎朝仕事の後に犬と歩く"],
    ["zh", "每天早上喝咖啡", "每天早上去散步"],
    ["number", "My walking target is 10000 steps", "The print run is 10000 copies."],
  ])("S3 everyday overlap alone is insufficient in %s", async (language, seed, control) => {
    file(first, control);
    file(second, "");
    expect(await forget(await remember("daily-" + language, seed))).toEqual([]);
  });

  it.each([10, 11])("S4 ranks the strongest match first and limits %i matches", async total => {
    const strong = "Linnet visits the orchard.";
    file(first, [...Array.from({ length: total - 1 }, (_, i) => "Linnet visit " + i), strong].join("\n"));
    const id = await remember("orchard-" + total, "The bird is called Linnet. Take it to the orchard " + total);
    const answer = await action(core ? { action: "notes-forget", noteIds: [id] }
      : { action: "forget", kind: "record", id, revision: 1, expectedHead: { state: "record", recordId: id, version: 1 } });
    expect([answer.similar?.length, answer.similar?.[0]?.text, !!answer.similarMore]).toEqual([10, strong, total > 10]);
  });

  // The result may only name a line as left behind when it still exists, and only a ticked line may leave.
  const answerOf = async (id: string) => action(core ? { action: "notes-forget", noteIds: [id] }
    : { action: "forget", kind: "record", id, revision: 1, expectedHead: { state: "record", recordId: id, version: 1 } });
  const rows = (name: string, sql: string, dir = home.info.dataDir) => {
    const db = new DatabaseSync(join(dir, name), { readOnly: true });
    try { return db.prepare(sql).all() as any[]; } finally { db.close(); }
  };
  const chunks = () => rows("messages.db", "SELECT id,version,text FROM memory_records WHERE id LIKE 'legacy:%' AND state='active' ORDER BY id");
  const synced = async (text: string, before = false) => {
    await home.close();
    await start(false);
    const path = file(first, text);
    if (before) {
      const folder = join(home.info.dataDir, "before-import");
      mkdirSync(folder);
      const db = new DatabaseSync(join(home.info.dataDir, "messages.db"));
      try { db.prepare("VACUUM INTO ?").run(join(folder, "messages.db")); } finally { db.close(); }
    }
    const { previewId } = await action({ action: "import-preview", selections: [{ kind: "bot", botId: first }] });
    await action({ action: "import-commit", previewId, track: true });
    await expect.poll(() => chunks().map(row => row.text).join(""), { timeout: 25000 }).toBe(text);
    return path;
  };
  const copyTo = async (id: string, version: number) => {
    await call("/api/projects", { clientId: "orchard", name: "Orchard", mode: "bots", purpose: "Plan", members: [first, second] });
    const room = (await call("/api/memory/status")).data.scopes.find((s: any) => s.kind === "room" && s.ownerKey === "orchard");
    return (await action({ action: "promote", id, version, scopeId: room.id })).record;
  };
  const upgrade = async () => {
    if (!core) return;
    writeFileSync(join(home.info.dataDir, "sync-before-upgrade"), "");
    await home.restart();
    headers["x-murage-surface-secret"] = (await call("/api/desktop-secret")).data.secret;
  };
  const held = () => core ? rows("memcore.db", "SELECT text FROM notes").map(row => row.text)
    : rows("messages.db", "SELECT text FROM memory_records WHERE state='active' AND text<>''").map(row => row.text);
  /** Ticks whatever the window offers, as an owner may. */
  const tickAll = async (answer: any) => {
    const ids = (answer.similar ?? []).map((row: Line) => row.id);
    if (ids.length) await action({ action: "forget-similar", ids });
    return ids.length;
  };
  const left = (answer: any) => (answer.similarLeft ?? []).map((row: Line) => [row.text, row.place]);

  it("S5 a line with a synced copy stays and is named as still there", async () => {
    const line = "Sorrel is the owner's beagle.", kept = "Save the blue bowl.";
    const path = await synced(line + "\n" + kept);
    await upgrade();
    const answer = await answerOf(await remember("dog-sorrel", "My dog is called Sorrel."));
    const offered = await tickAll(answer);
    expect([offered, left(answer), readFileSync(path, "utf8"), held().some(text => text.includes(line))])
      .toEqual([0, [[line, "Finch's notebook"]], line + "\n" + kept, true]);
  }, 45000);

  it("S8 a corrected copy of a synced line is never removed", async () => {
    const line = "Pay Sorrel $200", corrected = "Pay Sorrel $20";
    const path = await synced(line);
    const [chunk] = chunks();
    const copy = await copyTo(chunk.id, chunk.version);
    await action({ action: "correct", id: copy.id, version: copy.version, text: corrected });
    await upgrade();
    expect(held()).toContain(corrected);
    const answer = await answerOf(await remember("supplier-sorrel", "The supplier is called Sorrel."));
    await tickAll(answer);
    expect(held()).toContain(corrected);
    expect([left(answer), readFileSync(path, "utf8")]).toEqual([[[line, "Finch's notebook"]], line]);
  }, 45000);

  it("S9 a line split over two stored pieces is not reported as gone", async () => {
    const line = "My dog Sorrel lives at 19 Maple Lane.";
    const path = await synced("x".repeat(2044) + "\n" + line);
    expect(chunks().map(row => row.text.slice(-3)).slice(0, 1)).toEqual(["My "]);
    await upgrade();
    // The old store is emptied after a Forget in the new one, so only the two pieces are left to look at.
    if (core) {
      const db = new DatabaseSync(join(home.info.dataDir, "messages.db"));
      try { db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=OFF; DELETE FROM memory_evidence; DELETE FROM memory_records; DELETE FROM memory_source_versions"); } finally { db.close(); }
    }
    const answer = await answerOf(await remember("split-sorrel", "My dog is called Sorrel."));
    await tickAll(answer);
    expect(held().some(text => text.includes("dog Sorrel lives at 19 Maple Lane."))).toBe(true);
    expect([left(answer), readFileSync(path, "utf8").includes(line)]).toEqual([[[line, "Finch's notebook"]], true]);
  }, 45000);

  it("S10 a restore keeps the other lines of a copied notebook", async () => {
    const line = "Sorrel is my beagle", other = "Bring insulin";
    const path = await synced(line + "\n" + other);
    const [chunk] = chunks();
    await copyTo(chunk.id, chunk.version);
    await upgrade();
    const backup = join(home.info.dataDir, "copied-backup"), copy = join(backup, "workspaces", first, "MEMORY.md");
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, line + "\n" + other);
    if (core) snapshot(backup);
    const before = core ? rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' ORDER BY id", backup) : [];
    const answer = await answerOf(await remember("beagle-sorrel", "My dog is called Sorrel."));
    await tickAll(answer);
    let owed: Set<string> = new Set();
    if (core) {
      mergeDestinationMemoryDeletions(home.info.dataDir, backup);
      carryCoreForgets(home.info.dataDir, backup);
      const db = new DatabaseSync(join(backup, "messages.db"), { readOnly: true });
      try { owed = new Set(db.prepare(`SELECT digest FROM ${forgetRows(db, FORGET_OWED)} WHERE units=0`).all().map(row => String(row.digest))); } finally { db.close(); }
      expect(rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' ORDER BY id", backup)).toEqual(before);
    }
    expect(lineKeyed(other, owed)).toBe(false);
    expect([readFileSync(copy, "utf8"), readFileSync(path, "utf8"), left(answer)])
      .toEqual([line + "\n" + other, line + "\n" + other, [[line, "Finch's notebook"]]]);
  }, 45000);

  it("S14 a line that was also brought in from elsewhere stays and is named", async () => {
    const line = "Dunlin waits by the gate.";
    const path = file(first, line);
    const id = await remember("brought-dunlin", line);
    const db = new DatabaseSync(join(home.info.dataDir, core ? "memcore.db" : "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      if (core) db.prepare("UPDATE notes SET record=NULL,idem='stepback:'||id,text='Above it.'||char(10)||text||char(10)||'Below it.' WHERE id=?").run(id);
      else {
        const { scope } = db.prepare("SELECT scope_id AS scope FROM memory_records WHERE id=?").get(id) as { scope: string };
        const source = "bring-in:fixture:1";
        db.prepare("INSERT INTO memory_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(source, scope, null, null, null, 1, "fixture", "bring-in", "owner", "recorded", null, "active");
        db.prepare("INSERT INTO memory_source_versions VALUES(?,?,?,?,?)").run(source, 1, "fixture", JSON.stringify({ text: line }), Date.now());
        db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(id, source, Buffer.byteLength(line));
      }
    } finally { db.close(); }
    const answer = await answerOf(await remember("bird-dunlin", "The bird is called Dunlin."));
    expect([await tickAll(answer), left(answer), readFileSync(path, "utf8")]).toEqual([0, [[line, "Finch's notebook"]], line]);
  });

  it("S15 the same line in two notebooks is named in both places", async () => {
    const line = "Dotterel rests on the wall.";
    file(first, line); file(second, line);
    const answer = await answerOf(await remember("bird-dotterel", "The bird is called Dotterel."));
    expect([await tickAll(answer), left(answer)]).toEqual([0, [[line, "Reed's notebook"], [line, "Finch's notebook"]]]);
    file(second, "");
  });

  if (core) {
    const purge = async () => {
      await answerOf(await remember("unrelated", "Water the tulips."));
      await upgrade();
      expect(chunks()).toEqual([]);
    };

    const beforeImport = async () => {
      const dir = home.info.dataDir;
      // Go back to the same notebook before sync, with no imported copy yet.
      const early = join(dir, "before-import");
      mergeDestinationMemoryDeletions(dir, early);
      carryCoreForgets(dir, early);
      for (const name of ["messages.db", "memcore.db"]) {
        for (const suffix of ["", "-shm", "-wal"]) {
          const file = join(dir, name + suffix);
          if (existsSync(file)) renameSync(file, file + ".later");
        }
        if (existsSync(join(early, name))) copyFileSync(join(early, name), join(dir, name));
      }
      await upgrade(); await action({ action: "configure", mode: "active" });
    };

    it("S26 a corrected second piece blocks a duplicate and names the notebook", async () => {
      const line = "Sorrel is my beagle", text = "x".repeat(2037) + "\n" + line;
      const path = await synced(text);
      const part = chunks()[1]!;
      expect(part.text).toBe("my beagle");
      await action({ action: "correct", id: part.id, version: part.version, text: line });
      await upgrade();
      await purge();
      const answer = await answerOf(await remember("dog-duplicate", "My dog is called Sorrel."));
      expect([await tickAll(answer), left(answer), readFileSync(path, "utf8"), held().includes(line)])
        .toEqual([0, [[line, "Finch's notebook"]], text, true]);
    }, 45000);

    it.each([
      ["S24", "older project copy"], ["S25", "final line at byte 2048"], ["S27", "corrected first piece"],
      ["S29", "changed notebook after purge"],
    ])("%s restore respects the %s", async story => {
      const payment = story === "S27" || story === "S29";
      const line = payment ? "Pay Sorrel $200" : "Sorrel is my beagle";
      const other = "Bring insulin", prefix = story === "S24" ? "Start here\n" : "x".repeat(2047 - line.length) + "\n";
      // Include a real matching line after the zero so skipping all cuts cannot pass.
      const suffix = story === "S27" ? "0\n" + line : story === "S29" ? "0" : "";
      const original = prefix + line + (story === "S24" ? "\n" + other : suffix);
      const path = await synced(original, true);
      const head = chunks()[0]!, correction = prefix + "Pay Sorrel $20";
      let later = original;
      if (story === "S24") {
        await copyTo(head.id, head.version);
        later += "\nWater the tulips.";
        writeFileSync(path, later);
        const { previewId } = await action({ action: "import-preview", selections: [{ kind: "bot", botId: first }] });
        await action({ action: "import-commit", previewId, track: true });
        await expect.poll(() => chunks()[0]?.text).toBe(later);
      }
      if (story === "S27") await action({ action: "correct", id: head.id, version: head.version, text: correction });
      await upgrade();
      if (payment) await purge();
      const dir = home.info.dataDir, backup = join(dir, "after-import"), copy = join(backup, "workspaces", first, "MEMORY.md");
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, story === "S29" ? prefix + line : later);
      await home.stop();
      snapshot(backup);
      writeFileSync(path, payment ? line : original);
      await beforeImport();
      const answer = await answerOf(await remember("restore-sorrel", "My dog is called Sorrel."));
      expect(await tickAll(answer)).toBe(1);
      await home.stop();
      mergeDestinationMemoryDeletions(dir, backup);
      carryCoreForgets(dir, backup);
      const notes = rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' ORDER BY record", backup);
      const kept = notes.map(row => row.text.split("\n").filter((s: string) => s.trim()).join("\n")).sort();
      if (story === "S24") expect([...new Set(kept)]).toEqual([prefix + other, prefix + other + "\nWater the tulips."]);
      if (story === "S25") expect(kept).toEqual([prefix.trim()]);
      if (story === "S27") expect([notes.map(row => row.text).sort(), readFileSync(path, "utf8")]).toEqual([[correction, "0\n" + " ".repeat(line.length)].sort(), ""]);
      if (story === "S29") expect([kept, readFileSync(copy, "utf8")]).toEqual([["0", prefix + line], prefix.trim()]);
    }, 45000);

    it.each([
      ["S16", false, ""], ["S17", true, ""],
      ["S19", false, "x".repeat(2031) + "\n"], ["S20", true, "x".repeat(2031) + "\n"],
      ["S22", false, "x".repeat(2031) + "\n"], ["S23", true, "x".repeat(2031) + "\n"],
    ] as const)("%s restore cuts only the ticked line, including on a second carry", async (story, purged, prefix) => {
      const line = "Sorrel is my beagle", other = "Bring insulin", text = prefix + line + "\n" + other;
      const path = await synced(text, true);
      const promoted = story === "S22" || story === "S23";
      if (promoted) {
        const part = chunks()[1]!;
        await copyTo(part.id, part.version);
      }
      await upgrade();
      if (purged) await purge();
      const dir = home.info.dataDir, backup = join(dir, "after-import"), copy = join(backup, "workspaces", first, "MEMORY.md");
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, text);
      await home.stop();
      snapshot(backup);
      await beforeImport();
      const answer = await answerOf(await remember("beagle-restore", "My dog is called Sorrel."));
      expect(answer.similar?.map((row: Line) => row.text)).toEqual([line]);
      expect(await tickAll(answer)).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(prefix + other);
      await home.stop();
      for (let pass = 0; pass < 2; pass++) {
        mergeDestinationMemoryDeletions(dir, backup);
        carryCoreForgets(dir, backup);
        const db = new DatabaseSync(join(backup, "messages.db"), { readOnly: true });
        try {
          const keys = new Set(db.prepare(`SELECT digest FROM ${forgetRows(db, FORGET_OWED)} WHERE units=0`).all().map(row => String(row.digest)));
          const notes = rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' ORDER BY record", backup);
          const visible = (s: string) => s.split("\n").filter(line => line.trim()).join("\n");
          if (promoted) {
            const copies = rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' AND record NOT LIKE 'legacy:legacy:%'", backup);
            expect([copies.length > 0 && copies.every(row => visible(row.text) === other), lineKeyed(other, keys)]).toEqual([true, false]);
            continue;
          }
          expect([visible(notes.map(row => row.text).join("")), lineKeyed(other, keys), readFileSync(copy, "utf8")])
            .toEqual([prefix + other, false, prefix + other]);
          if (!purged) expect(visible(rows("messages.db", "SELECT text FROM memory_records WHERE state='active' ORDER BY id", backup)
            .map(row => row.text).join(""))).toBe(prefix + other);
        } finally { db.close(); }
      }
    }, 45000);

    it.each([
      ["first", "", "\nBring insulin\nSorrel likes walks."],
      ["middle", "Bring insulin\n", "\nSorrel likes walks."],
      ["last with newline", "Sorrel likes walks.\n", "\n"],
      ["last without newline", "Sorrel likes walks.\n", ""],
      ["last in a second chunk", "x".repeat(2048) + "\nSorrel likes walks.\n", ""],
      ["first with CRLF", "", "\r\nBring insulin\r\nSorrel likes walks."],
    ])("S30 restore after purge and append forgets only the selected line (%s)", async (_, before, after) => {
      const line = "Sorrel is my beagle", text = before + line + after;
      await synced(text, true);
      await upgrade();
      await purge();
      const dir = home.info.dataDir, backup = join(dir, "after-import"), copy = join(backup, "workspaces", first, "MEMORY.md");
      mkdirSync(dirname(copy), { recursive: true });
      const later = text + (text.endsWith("\n") ? "" : "\n") + "Water the tulips.";
      writeFileSync(copy, later);
      await home.stop();
      snapshot(backup);
      await beforeImport();
      const offered = await forget(await remember("beagle-append", "My dog is called Sorrel."));
      expect(offered.map(row => row.text).sort()).toEqual([line, "Sorrel likes walks."]);
      const ids = [offered.find(row => row.text === line)!.id];
      expect((await action({ action: "forget-similar", ids })).removed).toEqual(ids);
      await home.stop();
      mergeDestinationMemoryDeletions(dir, backup);
      carryCoreForgets(dir, backup);
      const notes = rows("memcore.db", "SELECT text FROM notes WHERE record LIKE 'legacy:%' ORDER BY record", backup);
      expect([notes.map(row => row.text).join(""), readFileSync(copy, "utf8")]).toEqual([
        text.replace(/Sorrel is my beagle\r?/, match => " ".repeat(match.length)), later.replace(/Sorrel is my beagle\r?\n/, ""),
      ]);
    }, 45000);

    it("S18 two short pieces never make a whole line safe to offer", async () => {
      const line = "Sorrel lives at 19 Orchard Lane", other = "Sorrel walks to Orchard school.";
      const text = "x".repeat(2031) + "\n" + line + "\n" + other;
      const path = await synced(text);
      await upgrade();
      await purge();
      const answer = await answerOf(await remember("orchard-split", "Sorrel visits Orchard."));
      expect([await tickAll(answer), readFileSync(path, "utf8"), left(answer).some(([s]: string[]) => s === line)])
        .toEqual([0, text, true]);
    }, 45000);
  }

  if (!core) it("S21 restore leaves a corrected copy and a longer line starting with the selection intact", async () => {
    const line = "Pay Sorrel $200", corrected = "Pay Sorrel $20", other = "Bring insulin";
    const prefix = "x".repeat(2047 - line.length) + "\n";
    const text = prefix + line + " tomorrow\n" + line + "\n" + other;
    await synced(text);
    const [head, chunk] = chunks();
    const copy = await copyTo(chunk.id, chunk.version);
    await action({ action: "promote", id: head.id, version: head.version, scopeId: copy.scopeId });
    await action({ action: "correct", id: copy.id, version: copy.version, text: corrected });
    const backup = join(home.info.dataDir, "copy-backup");
    mkdirSync(backup);
    const db = new DatabaseSync(join(home.info.dataDir, "messages.db"));
    try { db.prepare("VACUUM INTO ?").run(join(backup, "messages.db")); } finally { db.close(); }
    const later = home;
    await later.stop();
    try {
      await start(false);
      file(first, line);
      const answer = await answerOf(await remember("pay-restore", "The supplier is called Sorrel."));
      expect(await tickAll(answer)).toBe(1);
      mergeDestinationMemoryDeletions(home.info.dataDir, backup);
      expect(rows("messages.db", "SELECT text FROM memory_records WHERE state='active' ORDER BY id", backup)
        .map(row => row.text.trimEnd()).sort()).toEqual([" tomorrow\n" + " ".repeat(line.length) + "\n" + other, corrected, prefix + line, prefix + line].sort());
    } finally { await later.close(); }
  }, 45000);

  // The new memory has no Copy to.
  if (!core) it("S11 a corrected copy of a saved memory outlives a ticked line", async () => {
    const line = "Pay Plover $200 on delivery", corrected = "Pay Plover $20 on delivery";
    file(first, "");
    const id = await remember("plover-pay", line);
    const copy = await copyTo(id, 1);
    await action({ action: "correct", id: copy.id, version: copy.version, text: corrected });
    const answer = await answerOf(await remember("supplier-plover", "The supplier is called Plover."));
    expect(await tickAll(answer)).toBe(0);
    expect(held()).toEqual(expect.arrayContaining([line, corrected]));
    expect(left(answer)).toEqual([[line, "Your memory"]]);
  });
});
