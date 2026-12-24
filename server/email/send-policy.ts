// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Who can [bot] email without asking?" (design 3.3): the decision Murage makes before any Flux call. Pure: the caller hands in the
// policy, the draft and which exact addresses the owner has approved.
//
//   ask   every send and reply waits on the owner
//   auto  a reply to an approved first-writer, or a send to approved addresses, goes out; anything else waits
// H34 (MAIN-RULING :19822 (7)): the bot's level decides first. Ask is "ask" whatever the inbox switch says; Automatic (and Full) use
// the inbox switch, which is an Advanced override that can only tighten; No limits keeps its own path. The owner's express send
// (Sean 12-09 :19372; a clean turn, nobody on the Never email list) goes at any level and switch, and is flagged when an address is not on the trusted list.
// Content triggers hold otherwise (the owner's send skips attachment and length only at inbox "auto" to approved contacts): any attachment; more than 3 email addresses (in the text, or as recipients; this one holds the owner's send too) or more than
// 8,000 characters; a reply whose source is unauthenticated, not DMARC aligned, list mail, or not scanned complete and clear; any reply
// recipient besides the stored From; a cc to anyone not approved.
import { normalizeAddresses } from "./canonical.ts";
import type { ReplySource } from "./email-store.ts";

export type WhyCode =
  | "owner_send" | "approved_first_writer" | "trusted" | "owner_new_contact"
  | "waiting_ask" | "waiting_new_contact" | "waiting_attachment" | "waiting_long" | "waiting_many_addresses" | "waiting_source_unverified"
  | "waiting_extra_recipients" | "waiting_cc";

export const MAX_TEXT_CHARS = 8_000;
export const MAX_ADDRESSES = 3;
/** LEDGER-1026 H69 (Sean 11-06): while the owner's rule is on, at most this many of a bot's emails a UTC day. */
export const DAILY_CAP = 25;

const ADDRESS_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export type BotLevel = "ask" | "auto" | "full" | "unlimited";
export interface PolicyInput {
  policy: "ask" | "auto";
  /** The level of the turn that made the send; unknown is "ask". */
  level: BotLevel;
  kind: "send" | "reply";
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  attachmentCount: number;
  replySource: ReplySource | null;
  isApproved: (address: string) => boolean;
  /** On the owner's Never email list: the owner's express send still waits on it. */
  isBlocked?: (address: string) => boolean;
  /** The owner's own typed turn that read no outside content (never an email-triggered or routine one): its send is the owner's express send. */
  ownerTurn?: boolean;
}
export interface PolicyDecision { needsOwner: boolean; why: WhyCode }

export function distinctAddressesInText(text: string): number {
  return new Set((text.match(ADDRESS_IN_TEXT) ?? []).map(address => address.toLowerCase())).size;
}

export function decideSend(input: PolicyInput): PolicyDecision {
  const to = normalizeAddresses(input.to), cc = normalizeAddresses(input.cc);
  const ownerSend = input.ownerTurn === true && input.kind === "send" && ![...to, ...cc].some(address => input.isBlocked?.(address) === true);
  const policy = input.level === "ask" ? "ask" : input.policy;
  // The attachment and length holds skip only the owner's send at inbox "auto" to approved contacts (1024 owner-auto rule): Sean's 12-09 rule lifts the new-contact gate, not these
  const ownerContent = ownerSend && input.policy === "auto" && [...to, ...cc].every(address => input.isApproved(address));
  if (input.attachmentCount > 0 && !ownerContent) return { needsOwner: true, why: "waiting_attachment" };
  if (input.text.length > MAX_TEXT_CHARS && !ownerContent) return { needsOwner: true, why: "waiting_long" };
  if (distinctAddressesInText(`${input.subject}\n${input.text}`) > MAX_ADDRESSES || to.length + cc.length > MAX_ADDRESSES) return { needsOwner: true, why: "waiting_many_addresses" };
  if (input.kind === "reply") {
    const source = input.replySource;
    if (!source || !source.senderAuthenticated || source.listMail || source.scanStatus !== "complete" || source.scanVerdict !== "clear") return { needsOwner: true, why: "waiting_source_unverified" };
    const from = source.from.trim().toLowerCase();
    if (to.some(address => address !== from)) return { needsOwner: true, why: "waiting_extra_recipients" };
    // H73: replying to all would show everyone this inbox was a blind copy, so the owner decides
    if (source.blindCopy === true) return { needsOwner: true, why: "waiting_extra_recipients" };
    if (cc.some(address => !input.isApproved(address))) return { needsOwner: true, why: "waiting_cc" };
    if (policy === "ask") return { needsOwner: true, why: "waiting_ask" };
    return input.isApproved(from) ? { needsOwner: false, why: "approved_first_writer" } : { needsOwner: true, why: "waiting_new_contact" };
  }
  if (ownerSend) return { needsOwner: false, why: [...to, ...cc].every(address => input.isApproved(address)) ? "trusted" : "owner_new_contact" };
  if (cc.some(address => !input.isApproved(address))) return { needsOwner: true, why: "waiting_cc" };
  if (policy === "ask") return { needsOwner: true, why: "waiting_ask" };
  return to.length > 0 && to.every(address => input.isApproved(address)) ? { needsOwner: false, why: "trusted" } : { needsOwner: true, why: "waiting_new_contact" };
}
