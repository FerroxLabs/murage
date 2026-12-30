// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, lazy, Suspense, useContext, useState, type ComponentType, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { AnswerSlot } from "./SuggestedNext";
import "./reply-end.css";
import type { ThreadChips } from "@/lib/learned-chips";
import type { LearnedChipProps } from "./LearnedChip";

const absent = () => ({ default: () => null });
const LearnedChip = lazy<ComponentType<LearnedChipProps>>(() => import("./LearnedChip").then(module => ({ default: module.LearnedChip }), absent));
export const InspectLink = lazy(() => import("./memory-panel/InspectLink").catch(absent));

export const chipCount = (count: number) => t(count === 1 ? "learnedChip.count.one" : "learnedChip.count.many", { count });

const ChipsContext = createContext<(ThreadChips & { setTarget: (target: HTMLDivElement | null) => void }) | null>(null);
/** Opens the bot's Permissions section (where approvals live). Absent in a room, where the chip only says where approvals are. */
export const AccessLinkContext = createContext<(() => void) | null>(null);
export function AccessLinkProvider({ open, children }: { open: (() => void) | null; children: ReactNode }) {
  return <AccessLinkContext.Provider value={open}>{children}</AccessLinkContext.Provider>;
}
export function ChipsProvider({ value, children }: { value: ThreadChips; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const slot = target?.dataset.reply === value.latest && target?.dataset.scope === value.scope ? target : null;
  return <ChipsContext.Provider value={{ ...value, setTarget }}>
    <AnswerSlot.Provider value={{ slot, botId: value.botId }}>{children}</AnswerSlot.Provider>
  </ChipsContext.Provider>;
}

export function MessageChip({ messageId, botName }: { messageId: string; botName: string }) {
  const chips = useContext(ChipsContext);
  const [expanded, setExpanded] = useState(false);
  const botId = chips?.speakers.get(messageId);
  if (!chips || !botId) return null;
  const latest = !!chips.botId && chips.latest === messageId;
  const items = chips.byReply.get(messageId)?.filter(i => !i.botId || i.botId === botId);
  const show = !!items?.length || expanded;
  if (!latest && !show) return null;
  const active = items?.filter(i => i.state === "active") ?? [];
  return <div key={chips.scope + messageId} className="reply-end" ref={latest ? chips.setTarget : undefined}
    data-reply={messageId} data-scope={chips.scope} data-latest={latest || undefined}>
    {show && <Suspense fallback={null}><LearnedChip botName={botName} botId={botId} room={!chips.botId} items={items ?? []} handlers={chips.handlers}
      onOpenChange={setExpanded} onChanged={chips.reload} readBack={chips.readBack} /></Suspense>}
    {active.length > 0 && <span className="sr-only" role="status">{active.some(i => i.kind === "improved")
      ? t("learnedChip.merge.learned", { bot: botName, learned: chipCount(active.length) })
      : t("learnedChip.arrival", { bot: botName, things: chipCount(active.length) })}</span>}
  </div>;
}
