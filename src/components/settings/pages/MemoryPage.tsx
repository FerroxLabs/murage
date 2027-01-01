// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import MemorySection from "../../MemorySection";
import { MemoryBrowser } from "../../MemorySettings";
import { LAM_ANCHOR } from "../../ExportPasteNote";
import { MemoryNotesCard } from "../../MemoryNotesCard";
import { PartSlot, PartsHost } from "../../SettingsPrimitives";
import { Anchor } from "../../SettingsAnchor";
import { Button } from "../../ui/Button";
import { BotFaces } from "../../ui/BotFace";
import { PageCards } from "../PageCards";
import { landing, SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";

function MemoryRow({ anchor, title, action, faces, children }: { anchor: string; title: string; action: string; faces?: ReactNode; children: ReactNode }) {
  const { state } = useStore();
  const targeted = state.appSettingsAnchor === anchor;
  const [open, setOpen] = useState(targeted);
  const region = useId();
  useLayoutEffect(() => { if (targeted) setOpen(true); }, [targeted]);
  return <div>
    <SetRow title={title} actions={<Button aria-expanded={open} aria-controls={region} {...(anchor === LAM_ANCHOR ? landing(anchor) : {})}
      onClick={() => setOpen(!open)}>{open ? sw("settings.view.fewer") : faces ? <span className="flex items-center gap-2">{faces}{action}</span> : action}</Button>} />
    <div id={region} hidden={!open} className="px-4 pb-4">{children}</div>
  </div>;
}

function MemoryBots() {
  const { state } = useStore();
  const bots = state.bots.filter(bot => !bot.hidden);
  const count = bots.length;
  const action = count ? sw(count === 1 ? "settings.lookc.bots.one" : "settings.botsToggle", { count }) : sw("memorySettings.show");
  return <MemoryRow anchor="memory-bots-heading" title={sw("settings.lookc.memory.bots")} action={action} faces={count ? <BotFaces bots={bots} max={3} /> : undefined}>
    <PartSlot id="memory.bots" />
  </MemoryRow>;
}

function MemoryBrowserSlot({ children }: { children: ReactNode }) {
  const { state } = useStore();
  return <MemoryBrowser anchor={state.appSettingsAnchor} row>{children}</MemoryBrowser>;
}

export function memoryCards({ desktop }: Pick<SettingsPageProps, "desktop">): SettingsPageCard[] {
  const card = (name: string, anchor: string, render: () => ReactNode): SettingsPageCard => ({
    id: `memory.${name}`, anchor, simple: isSimpleCard(`memory.${name}`), render: () => deviceGate(desktop, anchor, render),
  });
  const slot = (name: string) => () => <PartSlot id={`memory.${name}`} />;
  const powerAnchor = "memory-heading";
  return [
    card("overview", powerAnchor, slot("overview")),
    card("how-it-learns", "memory-how-heading", () => <><PartSlot id="memory.how-it-learns" /><PartSlot id="memory.facts" /></>),
    card("bots", "memory-bots-heading", () => <MemoryBots />),
    card("notes", "memory-notes-heading", () => <MemoryNotesCard row />),
    card("learned", "memory-learned-heading", () => <MemoryRow anchor="memory-learned-heading" title={sw("settings.lookc.memory.history")} action={t("memoryPage.history.seeAll")}><PartSlot id="memory.learned" /></MemoryRow>),
    card("people", "memory-people-heading", () => <MemoryBrowserSlot><PartSlot id="memory.people" card /></MemoryBrowserSlot>),
    card("import", "memory-import-heading", () => <>
      <PartSlot id="memory.import" />
      <MemoryRow anchor={LAM_ANCHOR} title={t("learnAboutMe.title")} action={sw("memorySettings.show")}><PartSlot id="memory.about-me" /></MemoryRow>
    </>),
    card("mode", "memory-mode-heading", () => <>
      <Anchor id={powerAnchor}>
        <MemoryRow anchor={powerAnchor} title={t("memoryPage.on.label")} action={sw("memorySettings.show")}><PartSlot id="memory.power" /></MemoryRow>
      </Anchor>
      <PartSlot id="memory.mode" />
    </>),
    card("connection", "memory-connection-heading", slot("connection")),
    card("audience", "memory-audience-heading", slot("audience")),
    card("procedures", "memory-procedures-heading", slot("procedures")),
    card("reindex", "memory-reindex-heading", slot("reindex")),
    card("health", "memory-health-heading", () => <><PartSlot id="memory.refresh" /><PartSlot id="memory.health" /></>),
  ];
}

export default function MemoryPage({ mode, desktop }: SettingsPageProps) {
  const cards = memoryCards({ desktop });
  const render = (card: SettingsPageCard) => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>;
  const [overview, how, bots, notes, learned, people, imports, ...upkeep] = cards;
  return <PartsHost>
    {desktop === true && <>
      <div>
        <MemorySection cards />
        {overview!.render()}
      </div>
      <SetGroup title={sw("settings.lookc.memory.how")}>{render(how!)}{render(bots!)}</SetGroup>
      <SetGroup title={sw("settings.lookc.memory.what")}>{[notes!, learned!, people!, imports!].map(render)}</SetGroup>
      <h2 className="settings-small-label text-ink">{t("settings.l2.upkeep")}</h2>
    </>}
    <PageCards cards={desktop === true ? upkeep : cards} mode={mode} />
  </PartsHost>;
}
