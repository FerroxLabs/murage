// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path";
import { z } from "zod";
import { openSqlite } from "./sqlite-open.ts";
import { redactText } from "./redact.ts";

export const headings = { done: "DONE", with_bot: "HANDLE IT", open: "CARRY OVER", dropped: "DROP IT" } as const;
export const about = "ABOUT MY PAPER";
export const intro = "Morning brief answers";
export const ending = "Log every answer first. Then do only what is under HANDLE IT, using the saved cards for this build. If a card has a note, show me the new version before anything goes out. If anything changed since the page was built, stop and tell me. Report back by number.";
type Choice = keyof typeof headings;
type ItemStatus = Choice | "waiting";
interface Answer { id: string; code: string; title: string; status: Choice; note: string }
export const briefText = (s: string) => redactText(s, "shared").replace(/\b(?:\d[ -]?){12,19}\b/g, "…").replace(/\s+/gu, " ").trim();

export function parseAnswers(text: string) {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (text.length > 100_000 || lines.shift() !== intro || lines.pop() !== ending) throw new Error("Incomplete morning brief answers");
  const build = lines.shift()?.match(/^Build: ([a-z0-9-]+)$/)?.[1];
  if (!build) throw new Error("Missing build");
  const items: Answer[] = [];
  const feedback: { kind: "MORE" | "LESS" | "NEVER"; value: string }[] = [];
  let preferences = false;
  let status: Choice | undefined;
  let previous: Answer | undefined;
  for (const line of lines) {
    if (line === about && !preferences) { preferences = true; continue; }
    if (preferences) {
      const match = /^- (MORE|LESS) \[([a-z0-9-]+)\]$/.exec(line);
      if (match) feedback.push({ kind: match[1] === "MORE" ? "MORE" : "LESS", value: match[2] });
      else if (/^- NEVER .{1,160}$/u.test(line)) feedback.push({ kind: "NEVER", value: briefText(line.slice(8)) });
      else throw new Error("Cannot read paper feedback");
      continue;
    }
    const heading = (Object.keys(headings) as Choice[]).find(k => headings[k] === line);
    if (heading) { status = heading; previous = undefined; continue; }
    if (line.startsWith("Note: ") && previous) {
      previous.note = briefText(line.slice(6));
      previous = undefined;
      continue;
    }
    const match = /^- (\d+)\. (.+) \[([a-z0-9-]+)\]$/u.exec(line);
    if (!match || !status) throw new Error("Cannot read an answer line");
    previous = { code: match[1], title: match[2], id: match[3], status, note: "" };
    items.push(previous);
  }
  if ((!items.length && !feedback.length) || (preferences && !feedback.length) || new Set(items.map(i => i.id)).size !== items.length) throw new Error("Missing or repeated item");
  return { build, items, feedback };
}

const card = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/), code: z.string().regex(/^[1-9]\d*$/), title: z.string().min(1),
  names: z.array(z.string()), sender: z.string().optional(), facts: z.string(), grade: z.enum(["verified", "assumed", "unknown"]),
  checked: z.string(), app: z.string().optional(), at: z.string().optional(), accountId: z.string().optional(), messageId: z.string().optional(), sourceRevision: z.string().optional(), recommendation: z.string(), handle: z.string().optional(), draft: z.string().optional(),
  priority: z.number().optional(), due: z.string().optional(), if_ignored: z.string().optional(), link: z.string().optional(),
});
export type BriefCard = z.infer<typeof card>;
/** A card whose content belongs to a connected account: only its id and the owner's answer outlive a run. */
export type OpenCard = { id: string; app: string; accountId: string; messageId: string; sourceRevision?: string; at?: string; title: string; sender?: string };
export type Row = { id: string; status: ItemStatus; card: string; check_on: string; closed: string; outcome: string; basis: string };
export const savedCard = (row: Row) => card.parse(JSON.parse(row.card));
const due = (row: Row) => row.status === "waiting" && row.check_on <= new Date().toISOString().slice(0,10);
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);

const protectHistory = "CREATE TRIGGER IF NOT EXISTS keep_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'Brief history is permanent'); END;";

export class BriefTracker {
  private db;
  private owner: string;
  constructor(dir: string, botId: string) {
    if (!botId) throw new Error("Missing brief owner");
    this.owner = botId;
    this.db = openSqlite(join(dir, "morning-brief.db"));
    try {
      this.db.exec(`
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS items(
          owner TEXT, id TEXT, card TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','waiting','done','dropped','with_bot')),
          check_on TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, closed TEXT DEFAULT '', basis TEXT DEFAULT '',
          outcome TEXT DEFAULT '', PRIMARY KEY(owner,id));
        CREATE TABLE IF NOT EXISTS events(
          n INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, item TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP,
          who TEXT, what TEXT, note TEXT, source TEXT, FOREIGN KEY(owner,item) REFERENCES items(owner,id));
        CREATE TRIGGER IF NOT EXISTS keep_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'Brief history is permanent'); END;
        ${protectHistory}
        CREATE TABLE IF NOT EXISTS feedback(owner TEXT,build TEXT,kind TEXT,value TEXT,UNIQUE(owner,build,kind,value));
        CREATE TABLE IF NOT EXISTS builds(
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
      `);
    } catch (error) { this.close(); throw error; }
  }
  close() { this.db.close(); }
  forgetDeletedBot() {
    this.atomic(() => {
      // Only a committed bot deletion erases history. Other connections never see an unprotected table.
      this.db.exec("DROP TRIGGER keep_delete");
      for (const table of ["events", "feedback", "builds", "items"]) {
        this.db.prepare("DELETE FROM " + table + " WHERE owner=?").run(this.owner);
      }
      this.db.exec(protectHistory);
    });
  }
  private atomic<T>(write: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private event(id: string, what: string, note = "", who = "bot", source = "") {
    this.db.prepare("INSERT INTO events(owner,item,who,what,note,source) VALUES(?,?,?,?,?,?)")
      .run(this.owner, id, who, what, briefText(note), source);
  }
  private rows() { return this.db.prepare("SELECT * FROM items WHERE owner=?").all(this.owner) as Row[]; }
  open() { return this.rows().filter(r => !r.closed); }
  closed() { return this.rows().filter(r => r.closed); }
  show(id: string) { return this.db.prepare("SELECT * FROM items WHERE owner=? AND id=?").get(this.owner, id) as Row | undefined; }
  find(name: string) { return this.rows().filter(r => savedCard(r).names.some(n => n.toLowerCase() === name.toLowerCase())); }
  revision() {
    return JSON.stringify(this.db.prepare("SELECT (SELECT MAX(n) FROM events WHERE owner=?) AS n,(SELECT COUNT(*) FROM feedback WHERE owner=?) AS changes,(SELECT id FROM builds WHERE owner=? AND json_extract(data,'$.trial') IS NOT 1 ORDER BY rowid DESC LIMIT 1) AS id").get(this.owner, this.owner, this.owner));
  }
  available(item: { id: string; sourceRevision?: string }, row = this.show(item.id)) {
    return !row || row.status === "open" || due(row) || (!!row.closed && row.basis === "bot") || (row.status === "with_bot" && !!item.sourceRevision
      && savedCard(row).sourceRevision !== item.sourceRevision);
  }
  /** Open cards that a source has to confirm before they are shown again. */
  followed(): OpenCard[] {
    return this.rows().filter(row => row.status === "open" || due(row)).flatMap(row => {
      const { id, app, accountId, messageId, sourceRevision, at, title, sender } = savedCard(row);
      return app && accountId && messageId ? [{ id, app, accountId, messageId, sourceRevision, at, title, sender }] : [];
    });
  }
  check(input: BriefCard[]) {
    const rows = this.rows();
    const accepted = new Map<string, BriefCard>();
    const warnings: string[] = [];
    for (const next of input) {
      const row = rows.find(r => r.id === next.id);
      if (!this.available(next, row)) continue;
      if (!row && next.names.some(name => this.find(name).some(other => other.closed))) {
        warnings.push(next.id);
        continue;
      }
      const prior = row && savedCard(row);
      accepted.set(next.id, prior && /^(?:done|dropped) \d{4}-\d{2}-\d{2}/.test(prior.facts)
        ? { ...next, facts: prior.facts } : next);
    }
    for (const row of rows) {
      if (row.status !== "open" && !due(row)) continue;
      const saved = savedCard(row);
      const c = accepted.get(row.id) ?? (saved.app ? undefined : saved);
      if (c) accepted.set(row.id, due(row) ? { ...c, facts: "Check due " + row.check_on + ". " + c.facts,
        grade: "unknown", handle: undefined, draft: undefined } : c);
    }
    return { cards: Array.from(accepted.values(), (c, i) => ({ ...c, code: String(i + 1) })), warnings };
  }
  private add(c: BriefCard) {
    this.db.prepare(`INSERT INTO items(owner,id,card,status,check_on,created,updated)
      VALUES(?,?,?,'open',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT(owner,id) DO UPDATE SET card=excluded.card,status='open',closed='',outcome='',updated=CURRENT_TIMESTAMP,check_on=excluded.check_on`)
      .run(this.owner, c.id, JSON.stringify(c), tomorrow());
    this.event(c.id, "shown");
  }
  save<T extends { cards: BriefCard[]; trial?: boolean }>(id: string, data: T, revision: string, days = 30, publish?: () => void, announced: string[] = []) {
    return this.atomic(() => {
      if (this.revision() !== revision) throw new Error("The brief changed during this build");
      const cards = z.array(card).parse(data.cards);
      if (new Set(cards.map(c => c.id)).size !== cards.length) throw new Error("Repeated item");
      if (!data.trial) for (const c of cards) {
        const previous = this.show(c.id);
        if (previous && due(previous)) this.change(c.id, "open", "Check due " + previous.check_on, "bot", "");
        else if (!this.available(c, previous)) throw new Error("Item is already answered");
        this.add(c);
      }
      if (!data.trial) this.dropGone(announced);
      const event = JSON.parse(this.revision()).n ?? 0;
      this.db.prepare("INSERT INTO builds(id,owner,at,data) VALUES(?,?,?,?)").run(id, this.owner, Date.now(), JSON.stringify({ ...data, event }));
      publish?.();
      if (data.trial) return [];
      return this.db.prepare("DELETE FROM builds WHERE owner=? AND at<? RETURNING id")
        .all(this.owner, Date.now() - days * 86400000).map(r => String(r.id));
    });
  }
  /** Its record was looked up and no longer exists. */
  private dropGone(ids: string[]) { for (const id of ids) this.change(id, "dropped", "No longer at the source", "bot", ""); }
  closeGone(ids: string[]) { if (ids.length) this.atomic(() => this.dropGone(ids)); }
  endTrial() {
    this.db.prepare(`UPDATE builds SET data=json_remove(data,'$.cards','$.config')
      WHERE owner=? AND json_extract(data,'$.trial')=1 AND json_type(data,'$.cards') IS NOT NULL`).run(this.owner);
  }
  build(id: string) {
    return this.db.prepare("SELECT rowid, * FROM builds WHERE owner=? AND id=?").get(this.owner, id);
  }
  latest() {
    return this.db.prepare("SELECT rowid, * FROM builds WHERE owner=? AND json_extract(data,'$.trial') IS NOT 1 ORDER BY rowid DESC LIMIT 1").get(this.owner);
  }
  private lastEvent(id: string) {
    return this.db.prepare("SELECT n,what,source FROM events WHERE owner=? AND item=? ORDER BY n DESC LIMIT 1").get(this.owner, id);
  }
  private change(id: string, status: ItemStatus, note: string, basis: "owner" | "verified" | "bot", source: string, check = tomorrow()) {
    const row = this.show(id);
    if (!row || (basis === "verified" && !note.trim()) || (row.closed && !note.trim())) throw new Error("Missing record or reason");
    const closing = status === "done" || status === "dropped";
    if (!closing && (!/^\d{4}-\d{2}-\d{2}$/.test(check) || !Number.isFinite(Date.parse(check))
      || new Date(check).toISOString().slice(0,10) !== check)) throw new Error("Missing check date");
    const prior = row.closed && !closing ? `${row.status} ${row.closed}. ${briefText(note)}. ` : "";
    const old = savedCard(row);
    this.db.prepare("UPDATE items SET status=?,basis=?,closed=?,updated=CURRENT_TIMESTAMP,check_on=?,card=? WHERE owner=? AND id=?")
      .run(status, basis, closing ? new Date().toISOString() : "", closing ? "" : check,
        JSON.stringify({ ...old, facts: prior + old.facts, ...(prior ? { handle: undefined, draft: undefined, grade: "unknown" } : {}) }), this.owner, id);
    this.event(id, status, note, basis, source);
  }
  set(id: string, status: ItemStatus, note: string, basis: "owner" | "verified", check?: string) {
    this.atomic(() => this.change(id, status, note, basis, "", check));
  }
  note(id: string, text: string) { this.event(id, "note", text); }
  deliver(build: string, results: { id: string; state: string; handled: boolean; gone?: boolean }[], publish: () => void) {
    this.atomic(() => {
      for (const { id, state, handled, gone } of results) {
        const last = this.lastEvent(id);
        if (last?.source !== build || last.what !== "requested") throw new Error("The card changed during review");
        if (handled) this.change(id, "with_bot", "", "bot", build);
        if (gone) this.dropGone([id]);
        this.db.prepare("UPDATE items SET outcome=? WHERE owner=? AND id=?").run(briefText(state), this.owner, id);
        this.event(id, "outcome", state);
      }
      publish();
    });
  }
  preferences() {
    const never: string[] = [];
    const weights: Record<string,number> = Object.create(null);
    for (const row of this.db.prepare("SELECT kind,value FROM feedback WHERE owner=?").all(this.owner)) {
      const key = String(row.value);
      if (row.kind === "NEVER") never.push(key);
      else weights[key] = (weights[key] ?? 0) + (row.kind === "MORE" ? 1 : -1);
    }
    return { ...weights, never };
  }
  /** Every word the owner wants left out: this routine's own, or the last paper's, plus what was said on the page. */
  neverShow(own?: string[]): string[] {
    const last = this.latest();
    return [...new Set([...(own ?? (last && JSON.parse(String(last.data)).config?.never_show) ?? []), ...this.preferences().never])];
  }
  answers(text: string, delivery?: "pending") {
    const { build, items, feedback } = parseAnswers(text);
    return this.atomic(() => {
      const row = this.build(build);
      if (!row) throw new Error("Unknown brief");
      const data = JSON.parse(String(row.data));
      const cards = z.array(card).parse(data.cards);
      const stale = Number(row.rowid) < Number(this.latest()?.rowid ?? 0);
      if (stale && feedback.length) throw new Error("Use the latest brief");
      let changed = false;
      for (const f of feedback) {
        const insert = this.db.prepare("INSERT OR IGNORE INTO feedback VALUES(?,?,?,?)").run(this.owner, build, f.kind, f.value);
        if (insert.changes) changed = true;
      }
      const skipped: string[] = [];
      const claimed = [];
      for (const answer of items) {
        const saved = cards.find(c => c.id === answer.id && c.code === answer.code);
        if (!saved || (answer.status === "with_bot" && !saved.handle)) throw new Error("Unknown or changed item");
        const decision = this.db.prepare("SELECT what FROM events WHERE owner=? AND item=? AND source=? AND who='owner' ORDER BY n DESC LIMIT 1")
          .get(this.owner, saved.id, build);
        // Carry keeps a decision open until the owner makes a final choice.
        if (decision && (decision.what !== "open" || answer.status === "open")) {
          skipped.push(saved.code + ". Already answered. Skipped.");
          continue;
        }
        const last = this.lastEvent(saved.id);
        if (stale || (last && (data.trial || data.event !== undefined) && Number(last.n) > (data.event ?? 0) && !(last.source === build && last.what === "open"))) {
          throw new Error("Changed item");
        }
        const current = this.show(saved.id);
        if (data.trial) {
          if (answer.status === "open" || (!this.available(saved, current) && !(current && due(current)))) throw new Error("Changed item");
          this.add(saved);
        } else if (current?.status !== "open" || JSON.stringify(savedCard(current)) !== JSON.stringify(saved)) {
          throw new Error("Changed item");
        }
        if (delivery && answer.status === "with_bot") {
          this.change(saved.id, "open", answer.note, "owner", build);
          this.event(saved.id, "requested", "", "owner", build);
        } else this.change(saved.id, answer.status, answer.note, "owner", build);
        claimed.push({ ...answer, title: saved.title, card: saved });
      }
      return { build, replay: !changed && !claimed.length, items: claimed, skipped };
    });
  }
}
