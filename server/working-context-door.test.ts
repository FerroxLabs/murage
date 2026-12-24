// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LINEAGE-DESIGN-S6 rule 16: the working context's quoted reply is read through the reader door (bot-read.ts storedRowsShown). A reply the
// door does not show as stored, here because its hand-off or copy chain fails (rule 9), is left out of the block; the same reply with a
// chain that holds is quoted.
import { mkdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { DELETED_CHAT_REPLY } from "./memory/deleted-chat-reply.ts";
import { appendMessage, closeMessageDb } from "./message-db.ts";
import { murageLine } from "./murage-line.ts";
import type { Message } from "./store.ts";
import { workingContext, type WorkingContextInput } from "./working-context.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const lookup = vi.hoisted(() => ({ fails: false, asked: 0 }));
vi.mock("./memory/deleted-chat-reply.ts", async load => {
  const real = await load<typeof import("./memory/deleted-chat-reply.ts")>();
  return { ...real, deletedChatRepliesKeptFrom: (...args: Parameters<typeof real.deletedChatRepliesKeptFrom>) => { lookup.asked++; if (lookup.fails) throw new Error("database is locked"); return real.deletedChatRepliesKeptFrom(...args); } };
});

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const HOUR = 3_600_000;
let input: WorkingContextInput;
let n = 0;
const leaves = new Map<string, string>();
beforeEach(() => {
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  leaves.clear(); lookup.fails = false; lookup.asked = 0;
  input = {
    botId: "reed", currentThreadId: "reed-direct", now: NOW,
    bots: [{ id: "reed", threadId: "reed-direct", tasks: [{ threadId: "reed-task", title: "RWA follow-ups" }] }],
    groups: [{ id: "ops", name: "Ops", threadId: "ops-chat", memberIds: ["reed"] }],
    routines: [],
  };
});

/** A row chained on the thread's leaf, as the store appends. */
function say(threadId: string, text: string, at: number, extra: Partial<Message> = {}): Message {
  const parentId = leaves.get(threadId);
  const message = { id: `w${++n}`, role: "bot", kind: "text", text, at, from: { botId: "reed", name: "Reed", color: "blue" }, ...(parentId ? { parentId } : {}), ...extra } as Message;
  leaves.set(threadId, message.id);
  appendMessage(threadId, message);
  return message;
}
const block = (): string => workingContext(LineageAllowance.tool(1_000_000_000), input);

describe("16: the working context quotes a reply only when the door shows it", () => {
  it("control: a plain own reply is quoted", () => {
    say("ops-chat", "Backups checked.", NOW - HOUR);
    expect(block()).toContain(`- Channel "Ops", an hour ago: "Backups checked."`);
  });

  it("D1: the bot's own reply made with a deleted chat's words is quoted in none of its chats, its direct chat included", () => {
    const kept = say("reed-task", "KEPT_REPLY_CANARY", NOW - HOUR), db = database();
    expect(block(), "SETUP before the mark it is quoted").toContain("KEPT_REPLY_CANARY");
    // the rows the deletion's commit writes for it (revoke-commit.ts writeDeletedChatReplies)
    db.prepare("INSERT OR IGNORE INTO memory_thread_no(thread_id) VALUES('reed-task')").run();
    const no = Number(db.prepare("SELECT no FROM memory_thread_no WHERE thread_id='reed-task'").get()!.no);
    db.prepare("INSERT OR IGNORE INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn) VALUES(?,900,?,899)").run(no, kept.id);
    const lsn = Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(no, kept.id)!.lsn);
    db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(7)").run();
    db.prepare("INSERT INTO memory_deny_point(thread_id,lsn,revoke_id,reason,mark_lsn) VALUES('reed-task',?,7,?,901)").run(lsn, DELETED_CHAT_REPLY);
    expect(block(), "ITS DIRECT CHAT").not.toContain("KEPT_REPLY_CANARY");
    input.currentThreadId = "ops-chat";
    expect(block(), "A ROOM").not.toContain("KEPT_REPLY_CANARY");
    input = { ...input, currentThreadId: "reed-desk", bots: [{ ...input.bots[0]!, tasks: [...input.bots[0]!.tasks!, { threadId: "reed-desk", title: "Desk", channelProjectDesk: { groupId: "ops" } }] }] } as WorkingContextInput;
    expect(block(), "A PROJECT DESK").not.toContain("KEPT_REPLY_CANARY");
  });

  it("D1: when the check fails the quotes are left out and the block is still built", () => {
    say("ops-chat", "QUOTED_CANARY", NOW - HOUR);
    expect(block(), "SETUP it is quoted").toContain("QUOTED_CANARY");
    expect(lookup.asked, "one check for the chat").toBe(1);
    lookup.fails = true;
    expect(block()).not.toContain("QUOTED_CANARY");
    expect(lookup.asked, "SETUP the check was asked and failed").toBeGreaterThan(1);
    lookup.fails = false;
    expect(block(), "THE NEXT TURN").toContain("QUOTED_CANARY");
  });

  it("a reply whose hand-off source is gone is left out", () => {
    say("ops-chat", "HANDOFF_GONE_CANARY", NOW - HOUR, { handoffOf: { threadId: "elsewhere", messageId: "never-stored" } } as Partial<Message>);
    expect(block()).not.toContain("HANDOFF_GONE_CANARY");
  });

  it("a copy of a Murage-voice row is left out", () => {
    const voice = say("reed-task", "Murage status words", NOW - 3 * HOUR);
    const marked = murageLine({ id: "w-voice", role: "bot", kind: "text", text: "Murage status words", at: NOW - 2 * HOUR, parentId: voice.id }) as Message;
    appendMessage("reed-task", marked);
    leaves.set("reed-task", marked.id);
    say("ops-chat", "COPY_OF_MURAGE_CANARY", NOW - HOUR, { copyOf: { threadId: "reed-task", messageIds: [marked.id] } });
    expect(block()).not.toContain("COPY_OF_MURAGE_CANARY");
  });
});
