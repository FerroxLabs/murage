// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The place a chat's rows are filed under by the 1.0.26 capture: ONE pure function, called by the product (memory/routes.ts chatWindowPlace,
// with the live roster) and by the membench hard gate (with a fixture roster), so the gate cannot drift from the product (MAIN-RULING :13488 (2)).
// Owners: this file = q1026-capture; the gate that calls it = q1026-membench; rulings = MAIN.
import { directPlace, sharedPlace } from "./places.ts";
import type { MemoryRoster } from "../memory/policy.ts";

type Group = MemoryRoster["groups"][number];
const groupOf = (roster:MemoryRoster,threadId:string):Group|undefined =>
  roster.groupByThread?roster.groupByThread(threadId)??undefined:roster.groups.find(group=>group.threadId===threadId||group.tasks?.some(task=>task.threadId===threadId));
/** A room every member hears in full: its main chat (not one of its tasks), not a pair room, a project desk or a room split per member. Its rows go
 * to the room's place, the place memory/routes.ts memcoreShared gives that room's turns, so only the room's members read them (MAIN-RULING :13488 (1):
 * rooms are shared audiences; nothing is filed to the owner's direct place from a room). */
const sharedRoom = (group:Group,threadId:string) => group.threadId===threadId&&!group.dm&&!group.channelProject&&!group.partitionedFor&&!group.dmAudience;

/** A bot's own chats with the owner (its main chat and its unshared tasks: the bot's direct place) and a room's main chat (the room's place);
 * every other chat is not indexed in this slice (fails closed; pair rooms, desks, team tasks, room tasks and guests are NEXT). `ownerChat` says
 * the thread's human is the workspace owner (a task bound to a channel person is that person's chat, not the owner's). */
export function chatWindowPlaceIn(roster:MemoryRoster,threadId:string,ownerChat:(threadId:string)=>boolean):string|null {
  const group=groupOf(roster,threadId);
  if(group)return sharedRoom(group,threadId)&&ownerChat(threadId)?sharedPlace("room",group.id):null;
  const bot=roster.bots.find(entry=>entry.threadId===threadId||entry.tasks?.some(task=>task.threadId===threadId&&!task.sharedWork&&!task.channelProjectDesk));
  return bot&&ownerChat(threadId)?directPlace(bot.id):null;
}
/** The bots whose forgotten-phrase lists a chat's rows are checked against (C4d): the chat's bot, or every member of a room; null: not indexed. */
export function chatWindowBotsIn(roster:MemoryRoster,threadId:string):readonly string[]|null {
  const group=groupOf(roster,threadId);
  if(group)return [...group.memberIds];
  const bot=roster.bots.find(entry=>entry.threadId===threadId||entry.tasks?.some(task=>task.threadId===threadId));
  return bot?[bot.id]:null;
}
