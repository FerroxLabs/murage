// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first start that makes the refused-sends file (refused-sends.ts) while the disk takes only part of it: there was no earlier list, so no
// send was refused, and a message a crash left without an answer goes out after the restart as it does on any other start. Real server; the
// crash is a real SIGKILL right after the message was accepted.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { refusedSendsPath } from "./refused-sends.ts";

const SOURCE = `{
  const fs = (await import("node:fs")).default, path = await import("node:path"), { syncBuiltinESMExports } = await import("node:module");
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const data = process.env.MURAGE_DATA_DIR, kill = path.join(data, "kill-after-accept"), full = path.join(data, "refused-file-no-room");
  // the process dies the moment the accepted message is committed
  let accepted = null;
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec, from = new WeakMap();
  const settled = db => { if (accepted === db && !db.isTransaction) { fs.unlinkSync(kill); process.kill(process.pid, "SIGKILL"); } };
  DatabaseSync.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest); if (String(sql).includes("INSERT INTO owner_sends")) from.set(st, this); return st; };
  DatabaseSync.prototype.exec = function (...args) { const out = exec.apply(this, args); settled(this); return out; };
  for (const name of ["run", "get", "all"]) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function (...args) { const out = original.apply(this, args), db = from.get(this); if (db && fs.existsSync(kill)) { accepted = db; settled(db); } return out; };
  }
  // the volume beside the data folder takes part of the new file, then has no room
  const open = fs.openSync, write = fs.writeSync; let short = null;
  fs.openSync = (file, flags, ...rest) => { const fd = open(file, flags, ...rest); short = flags === "wx" && String(file).endsWith("-refused-sends") && fs.existsSync(full) ? fd : short === fd ? null : short; return fd; };
  fs.writeSync = (fd, text, ...rest) => { if (fd !== short) return write(fd, text, ...rest); fs.appendFileSync(full, "hit"); write(fd, String(text).slice(0, 4096), 0); throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" }); };
  syncBuiltinESMExports();
}`;
let fixture: VerificationServer | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

it("a message a crash left unanswered goes out at the next start although the new file beside the data folder could not be finished", async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: SOURCE, turnLog: { replies: ["First reply.", "Second reply."] } });
  const root = fixture.info.dataDir, file = (name: string) => join(root, name);
  const call = async (path: string, method = "GET", body?: unknown) => {
    const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string };
    const answer = await fetch(fixture!.info.url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: answer.status, body: await answer.json().catch(() => null) as any };
  };
  const status = () => { const db = new DatabaseSync(file("messages.db"), { readOnly: true }); try { db.exec("PRAGMA busy_timeout=5000"); return (db.prepare("SELECT status FROM owner_sends WHERE send_id='first-start-0001'").get() as { status: string } | undefined)?.status; } finally { db.close(); } };
  const bot = (await call("/api/bots", "POST", { name: "Moss" })).body.bot as { id: string; threadId: string }, text = "fixture words a crash left waiting";
  const gone = new Promise(resolve => fixture!.child.once("exit", resolve));
  writeFileSync(file("kill-after-accept"), "");
  await call(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text, sendId: "first-start-0001" }).catch(() => null);
  await gone;
  expect(status(), "setup: accepted, never answered").toBe("sending");
  // as on the first start of a version that keeps this file
  rmSync(refusedSendsPath(root), { force: true }); writeFileSync(file("refused-file-no-room"), "");
  await fixture.restart();
  expect(readFileSync(file("refused-file-no-room"), "utf8"), "setup: the new file met the full volume").toContain("hit");
  const turns = () => existsSync(fixture!.fixtureTurnLogPath) ? readFileSync(fixture!.fixtureTurnLogPath, "utf8").split("\n").filter(line => line.includes(text)).length : 0;
  await expect.poll(() => ["sending", "queued", "dispatched", "started"].includes(status() ?? ""), { timeout: 60_000 }).toBe(false);
  expect({ status: status(), turns: turns() }).toEqual({ status: "delivered", turns: 1 });
}, 180_000);
