// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { api, useStoreIfAny } from "@/state/store";
import { t } from "@/lib/i18n";
import { waitingSinceTime } from "@/lib/needs-keys";
import type { InboxItem, InboxLink, InboxPage, InboxView } from "../../../shared/inbox";
import { readRequestCard } from "../InboxRequest";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";

/** Read times through the same scoped list as Show snoozed. Never infer a return time from the current clock. */
export function useReminderLine(view: InboxView, count: number, revision: number) {
  const [line, setLine] = useState("");
  useEffect(() => {
    setLine("");
    if (!count) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const times: number[] = [];
      let after = "";
      for (let page = 0; times.length < count; page++) {
        const params = new URLSearchParams({ view, page: String(page), pageSize: "100", includeSnoozed: "true" });
        if (after) params.set("after", after);
        const data = await api(`/api/inbox?${params}`, { signal }) as InboxPage;
        if (signal.aborted || data.preparing) return;
        for (const row of data.items) if (row.decision && row.snoozedUntil && row.snoozedUntil > Date.now()) times.push(row.snoozedUntil);
        if (!data.next || after === data.next || (page + 1) * 100 >= data.total) break;
        after = data.next;
      }
      if (times.length !== count) return;
      const groups = new Map<number, number>();
      for (const time of times.sort((a, b) => a - b)) groups.set(time, 1 + (groups.get(time) ?? 0));
      setLine([...groups].map(([at, n]) => t(n === 1 ? "ux.l2b.list.laterOne" : "ux.l2b.list.later", { n, time: waitingSinceTime(at, Date.now()) })).join(" "));
    })().catch(() => { /* The count and Show snoozed are still available. */ });
    return () => controller.abort();
  }, [count, view, revision]);
  return line || (count === 1 ? t("ux.l2b.snooze.hiddenOne") : t("ux.l2b.snooze.hiddenMany", { n: count }));
}

type Recent = { item: InboxItem; at: number; line: string };
export function LookBack({ empty, choose, onOpen, revision }: {
  empty: boolean; choose: (view: InboxView) => void; onOpen: (link: InboxLink) => void; revision: number;
}) {
  const store = useStoreIfAny();
  const [history, setHistory] = useState<{ answered: Recent[]; results: InboxItem[] }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (view: string, pageSize: number) => api(`/api/inbox?view=${view}&pageSize=${pageSize}`, { signal }) as Promise<InboxPage>;
    void Promise.all([read("all", 25), read("results", 3)]).then(async ([all, results]) => {
      if (signal.aborted || all.preparing || results.preparing) return;
      const answered: Recent[] = [];
      await Promise.all(all.items.filter(item => item.kind === "request" && item.status === "resolved").slice(0, 3).map(async item => {
        const card = await readRequestCard(item.link, signal);
        if (card?.answered && typeof card.answeredAt === "number") answered.push({ item, at: card.answeredAt, line: card.wants || card.title });
      }));
      if (!signal.aborted) setHistory({ answered: answered.sort((a, b) => b.at - a.at), results: results.items });
    }).catch(() => { /* The tabs still open their own lists. */ });
    return () => controller.abort();
  }, [revision]);
  const now = Date.now();
  const next = (store?.state.routines ?? []).filter(r => r.enabled && r.nextRunAt && r.nextRunAt > now).sort((a, b) => a.nextRunAt! - b.nextRunAt!).slice(0, 3);
  const recent = history?.answered ?? [];
  const results = history?.results ?? [];
  return <section className="mt-4">
    <h2 className="lk-sub">{t("ux.l2b.list.back")}</h2>
    {empty && history && !recent.length && !results.length && !next.length && <p className="lk-meta px-4 py-3">{t("ux.l2b.list.example")}</p>}
    <div className="lk-cols">
      {recent.length > 0 && <Card>
        <Button kind="quiet" onClick={() => choose("all")}>{t("ux.l2b.list.recent")}</Button>
        {recent.map(({ item, line, at }) => <button key={item.id} className="lk-row w-full text-start" onClick={() => onOpen(item.link)}>
          <span className="lk-row-main break-words">{line}<small className="lk-meta block">{item.sourceLabel} · {waitingSinceTime(at, now)}</small></span>
        </button>)}
      </Card>}
      <div className="lk-stack">
        {next.length > 0 && <Card>
          <Button kind="quiet" onClick={() => choose("routines")}>{t("ux.l2b.list.next")}</Button>
          {next.map(r => <p key={r.id} className="lk-row break-words">{waitingSinceTime(r.nextRunAt!, now)} · {r.name}</p>)}
        </Card>}
        {results.length > 0 && <Card>
          <Button kind="quiet" onClick={() => choose("results")}>{t("ux.l2b.list.results")}</Button>
          {results.map(item => <button key={item.id} className="lk-row w-full break-words text-start" onClick={() => onOpen(item.link)}>{item.title} · {item.sourceLabel}</button>)}
        </Card>}
      </div>
    </div>
    <div className="flex flex-wrap gap-2">
      <Button kind="quiet" onClick={() => choose("all")}>{t("ux.l2b.list.all")}</Button>
      <Button kind="quiet" onClick={() => choose("results")}>{t("learningScreen.results.heading")}</Button>
      <Button kind="quiet" onClick={() => choose("routines")}>{t("nav.routines")}</Button>
    </div>
  </section>;
}
