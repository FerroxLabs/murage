import { useChatResource } from "@/lib/chat-previews";
import { chatsEligible, compareGen, useChatsGen, type ChatsGen } from "@/lib/chats-gen";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Chats door at 50+ chats (UX L6B, UX-FIRSTRUN-SCALE-1012.md 2.2): Bots,
// Projects, Channels and Archived, each collapsible and remembered. One row
// per bot or place ("Nova · Morning brief · 08:02"); "3 chats" opens the rest
// under it; "14 older" folds what is past 30 days; Archived starts folded with
// its count and loads its chats only when opened. Loaded with All chats, which
// is itself a lazy chunk, so the first paint does not carry it.
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Pin } from "lucide-react";
import { chatTime, chatsRequestPath, chatTitle, type ChatPage, type ChatRow } from "@/lib/all-chats";
import {
  chatsSections,
  chatsSectionTitle,
  loadFoldedChatsSections,
  saveFoldedChatsSections,
  type ChatOwnerRow,
  type ChatsSectionKey,
  type ChatsSectionView,
} from "@/lib/chats-sections";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { Badge, Count, Dot } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Row, Rows } from "./ui/Row";

export interface AllChatsSectionsProps {
  rows: readonly ChatRow[];
  listGen?: ChatsGen | null;
  now: number;
  waiting: (row: ChatRow) => number;
  ownerName: (row: ChatRow) => string;
  avatar: (row: ChatRow) => ReactNode;
  time: (at: number) => string;
  preview?: (row: ChatRow) => string;
  renderChat: (row: ChatRow, eligible: boolean) => ReactNode;
  onOpenRow: (row: ChatRow) => void;
  /** GET a chats page; the archived count and rows come from here */
  fetchPage: (path: string) => Promise<ChatPage>;
  /** tests: start with these sections folded instead of the remembered ones */
  folded?: readonly ChatsSectionKey[];
  archivedCount?: number;
  onArchivedCount?: (count: number) => void;
  archived?: { total: number; rows: ChatRow[]; gen?: ChatsGen };
  /** tests: owner rows and older folds open at start, by key */
  expanded?: readonly string[];
}

const retainArchivedCount = (page: ChatPage): ChatPage => ({ total: page.total, chats: [], next: null });

export function AllChatsSections(props: AllChatsSectionsProps) {
  const { rows, now, waiting, fetchPage } = props;
  const [folded, setFolded] = useState<ChatsSectionKey[]>(() => [...(props.folded ?? loadFoldedChatsSections())]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(props.expanded));
  const archivedFolded = folded.includes("archived");
  const proof = useChatsGen();
  const [supplied, setSupplied] = useState(() => props.archived ? { ...props.archived, gen: props.archived.gen } : null);
  const suppliedCurrent = supplied && supplied.gen && (!proof.known || compareGen(supplied.gen, proof.known) === "same");
  useEffect(() => { if (supplied && !suppliedCurrent) setSupplied(null); }, [supplied, suppliedCurrent]);
  const archivedPage = useChatResource<ChatPage>(suppliedCurrent ? null : chatsRequestPath({ archived: true }, null, "", archivedFolded ? 1 : 50), fetchPage, 0, retainArchivedCount);
  const [localCount, setLocalCount] = useState(props.archived?.total ?? 0);
  useEffect(() => { if (archivedPage.data) { setLocalCount(archivedPage.data.total); props.onArchivedCount?.(archivedPage.data.total); } }, [archivedPage.data, props.onArchivedCount]);
  const archivedEligible = suppliedCurrent ? chatsEligible(supplied.gen, proof) : archivedPage.eligible;
  const archived = { total: props.archivedCount ?? localCount, rows: archivedFolded ? [] : suppliedCurrent ? supplied.rows : archivedPage.data?.chats ?? [] };

  const sections = chatsSections([...rows, ...(archived.rows ?? [])], now, waiting, archived.total);
  const toggleSection = (key: ChatsSectionKey) => setFolded((before) => {
    const next = before.includes(key) ? before.filter((entry) => entry !== key) : [...before, key];
    saveFoldedChatsSections(next);
    return next;
  });
  const toggle = (key: string) => setOpen((before) => {
    const next = new Set(before);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const ownerRow = (owner: ChatOwnerRow) => {
    const latest = owner.latest;
    const eligible = (row: ChatRow) => row.archived ? archivedEligible : chatsEligible(props.listGen, proof);
    const more = owner.chats.length > 1;
    const expanded = open.has(owner.key);
    const chats = `${owner.chats.length} chats`;
    return (
      <Row
        key={owner.key}
        lead={props.avatar(latest)}
        title={
          <span data-chats-owner={owner.key} data-chat-row={latest.threadId} className="flex min-w-0 items-center gap-1.5">
            <span className="max-w-[40cqw] shrink-0 truncate @max-[340px]/lk-page:max-w-[22cqw]">{props.ownerName(latest)}</span>
            <span aria-hidden="true" className="font-normal text-ink-secondary">·</span>
            <span dir="auto" className={cn("min-w-0 truncate", latest.unread && "font-semibold")}>{chatTitle(latest.title, Boolean(latest.routine))}</span>
            {latest.unread && <span className="sr-only">Unread</span>}
          </span>
        }
        meta={eligible(latest) ? props.preview?.(latest) : t("chats.previews.checking")}
        trail={
          <>
            {owner.waiting > 0 && <span data-chats-waiting><span aria-hidden="true"><Count value={owner.waiting} loud /></span><span className="sr-only">{`${owner.waiting} waiting`}</span></span>}
            {owner.waiting > 0 && <span className="@max-[600px]/lk-page:hidden"><Badge tone="accent">{t("nav.needsYou")}</Badge></span>}
            {latest.pinned && <Pin size={14} aria-label="Pinned" />}
            {latest.unread && <Dot tone="accent" />}
            <time dateTime={new Date(chatTime(latest)).toISOString()}> {props.time(chatTime(latest))}</time>
          </>
        }
        actions={more && (
          <Button kind="quiet" after={expanded ? ChevronUp : ChevronDown} aria-expanded={expanded} aria-label={chats} data-chats-more={owner.key} onClick={() => toggle(owner.key)}>
            {owner.chats.length}<span className="@max-[520px]/lk-page:hidden"> chats</span>
          </Button>
        )}
        onOpen={() => props.onOpenRow(latest)}
      >
        {more && expanded && <Rows label={`Chats with ${props.ownerName(latest)}`}>{owner.chats.map((chat) => props.renderChat(chat, eligible(chat)))}</Rows>}
      </Row>
    );
  };

  const section = (view: ChatsSectionView) => {
    const isFolded = folded.includes(view.key);
    const olderKey = `older:${view.key}`;
    const Chevron = isFolded ? ChevronRight : ChevronDown;
    return (
      <section key={view.key} data-chats-section={view.key} aria-labelledby={`chats-section-${view.key}`}>
        <h3 id={`chats-section-${view.key}`} className="sticky top-0 z-10 bg-card">
          <button type="button" aria-expanded={!isFolded} onClick={() => toggleSection(view.key)} className="lk-sub flex min-h-11 w-full items-center gap-1.5 text-start hover:text-ink">
            <Chevron size={14} aria-hidden="true" />
            {chatsSectionTitle(view, archived.total)}
          </button>
        </h3>
        {!isFolded && (
          <div className="px-2 pb-2">
            <Rows>{view.rows.map(ownerRow)}</Rows>
            {view.older.length > 0 && (
              <>
                <Button kind="quiet" after={open.has(olderKey) ? ChevronUp : ChevronDown} aria-expanded={open.has(olderKey)} data-chats-older={view.key} onClick={() => toggle(olderKey)}>
                  {open.has(olderKey) ? "Show less" : `${view.older.length} older`}
                </Button>
                {open.has(olderKey) && <Rows>{view.older.map(ownerRow)}</Rows>}
              </>
            )}
          </div>
        )}
      </section>
    );
  };

  // "3 chats" stays beside the time, also on a phone, where a row's buttons would otherwise take a line of their own,
  // and the chats under an owner keep the width there.
  return <Card><div data-chats-sections className="@max-[520px]/lk-page:[&_.lk-item>.lk-row-under]:ps-3 [&_.lk-row]:flex-nowrap [&_.lk-row>.lk-row-acts]:basis-auto [&_.lk-row>.lk-row-acts]:ps-0 [&_.lk-row>.lk-row-main]:basis-0">{sections.map(section)}</div></Card>;
}
