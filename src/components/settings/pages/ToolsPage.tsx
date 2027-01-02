// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings v10 Tools page (A3, owner: sv10-tools). 21 rows in page order (src/lib/tools-page.ts). Two switches, in order:
// the app-wide one here (Web search, Read web pages), then the bot's own (the "Which bots" sheet). The Web search sheet
// holds the provider choice and, per engine, whether Murage's reader switch is enforced (generated from the routing table).
import { useId, useRef, useState } from "react";
import { webSearchSwitch } from "../../../../shared/web-search-switch";
import { botsOffCount, readerRows, rowAppOn, TOOL_ROWS, type ToolRow } from "@/lib/tools-page";
import { tw } from "@/lib/tools-page-words";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { settingsPageLabel } from "@/lib/settings-sections";
import { fromAnswer } from "@/state/answer-tag";
import { api, useStore, type BotAnnouncement, type ConfigStatus } from "@/state/store";
import SearchImagesDictationPage from "./SearchImagesDictationPage";
import { sw } from "@/lib/settings-words";
import { SetGroup, SetRow } from "../SettingRows";
import { Notice } from "../../ui/Notice";
import { Card, Switch } from "../../SettingsPrimitives";
import { BOX_FRAME, BoxBody, BoxHead } from "../../ui/BoxShell";
import { Button } from "../../ui/Button";
import { BotFaces } from "../../ui/BotFace";
import { deviceGate } from "./page-kit";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div role="presentation" className="overlay-inset fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onKeyDown={event => { if (event.key === "Escape") onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} data-tools-sheet className={`${BOX_FRAME} max-h-[min(85vh,calc(var(--vvh,100dvh)-2rem))] w-full max-w-xl rounded-xl bg-card p-4`}>
        <BoxHead className="mb-3">
          <div className="text-[15px] font-medium text-ink">{title}</div>
          <button type="button" autoFocus onClick={onClose} className={`min-h-11 rounded-md px-3 text-[13px] ${focus}`}>{tw("settings.tools.sheetClose")}</button>
        </BoxHead>
        <BoxBody>{children}</BoxBody>
      </div>
    </div>
  );
}

function WhichBots({ row, onError }: { row: ToolRow; onError: (message: string) => void }) {
  const { state, dispatch } = useStore();
  const [pending, setPending] = useState<Set<string>>(new Set());
  const tool = row.perBot;
  if (!tool) return null;
  const set = async (botId: string, off: boolean) => {
    setPending(previous => new Set(previous).add(botId));
    try {
      const saved = await api(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify({ toolOff: { tool, off } }) });
      dispatch({ type: "botPatched", ...fromAnswer(saved.bot), bot: saved.bot as BotAnnouncement });
    } catch { onError(tw("settings.tools.saveError")); }
    finally { setPending(previous => { const next = new Set(previous); next.delete(botId); return next; }); }
  };
  return (
    <section aria-label={tw("settings.tools.whichBots")}>
      <div className="text-[13px] font-medium text-ink">{tw("settings.tools.whichBots")}</div>
      <p className="mb-2 text-[12.5px] text-ink-secondary">{tw("settings.tools.whichBotsNote")}</p>
      <ul className="flex flex-col gap-1">
        {state.bots.filter(bot => !bot.hidden).map(bot => (
          <li key={bot.id} className="flex items-center justify-between gap-3">
            <span className="text-[13px] text-ink">{bot.name}</span>
            <Switch className="settings-switch" checked={bot.toolsOff?.includes(tool) !== true} disabled={pending.has(bot.id)} aria-label={bot.name}
              onClick={() => void set(bot.id, bot.toolsOff?.includes(tool) !== true)} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReaderList() {
  return (
    <section aria-label={tw("settings.tools.readersTitle")} className="mt-4">
      <div className="text-[13px] font-medium text-ink">{tw("settings.tools.readersTitle")}</div>
      <ul data-reader-list className="mt-1 flex flex-col gap-1 text-[12.5px] text-ink-secondary">
        {readerRows().map(row => <li key={row.driver} data-reader={row.driver} data-enforced={row.enforced}>{row.enforced ? `${row.driver}: ${tw("settings.tools.readerEnforced")}` : `${row.driver}: ${row.limit}`}</li>)}
      </ul>
    </section>
  );
}

function ToolsContent(props: SettingsPageProps) {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState<ToolRow | null>(null);
  const [error, setError] = useState("");
  const [ask, setAsk] = useState<string | null>(null);
  const gate = useRef(false);
  const [showTools, setShowTools] = useState(false);
  const inventory = useId();
  const cfg = state.config;
  const known = TOOL_ROWS.filter(row => row.appSwitch);
  const on = known.filter(row => rowAppOn(row, cfg ?? undefined)).length;

  const save = async (patch: object) => {
    if (gate.current) return;
    gate.current = true; setError("");
    try {
      const config = await api("/api/config", { method: "PUT", body: JSON.stringify(patch) }) as ConfigStatus;
      dispatch({ type: "configStatus", config });
    } catch { setError(tw("settings.tools.saveError")); }
    finally { gate.current = false; }
  };
  const flip = (row: ToolRow, next: boolean) => {
    if (row.appSwitch === "webRead") return void save({ webRead: { enabled: next } });
    const patch = webSearchSwitch(cfg?.webSearch, next);
    if (patch.needsAsk) return setAsk(patch.provider);
    void save({ webSearch: { provider: patch.provider }, ...(patch.lastProvider ? { webSearchLast: patch.lastProvider } : {}) });
  };
  const sheetBody = (row: ToolRow) => (
    <>
      {row.id === "web-search" ? <><p className="mb-3 text-[12.5px] text-ink-secondary">{tw("settings.tools.searchOffNote")}</p><ReaderList /></> : null}
      {row.id === "web-read" ? <p className="mb-3 text-[12.5px] text-ink-secondary">{tw("settings.tools.readOffNote")}</p> : null}
      <WhichBots row={row} onError={setError} />
    </>
  );
  return (
    <div data-tools-page className="flex flex-col gap-3">
      {cfg && <Notice tone="ok" title={tw("settings.tools.summary", { on, known: known.length })} />}
      <SearchImagesDictationPage {...props}>
      {error ? <p role="alert" className="text-[12.5px] text-danger">{error}</p> : null}
      {ask ? (
        <Card title={tw("settings.tools.askPaid", { provider: ask })}>
          <Button kind="primary" onClick={() => { const provider = ask; setAsk(null); void save({ webSearch: { provider } }); }}>{tw("settings.tools.askYes")}</Button>
        </Card>
      ) : null}
      <SetGroup title={sw("settings.lookc.tools.builtIn")}>
        <SetRow title={sw("settings.lookc.tools.inventory")} actions={
          <Button aria-expanded={showTools} aria-controls={inventory} onClick={() => setShowTools(!showTools)}>
            {showTools ? sw("settings.view.fewer") : sw("settings.lookc.tools.showAll", { count: TOOL_ROWS.length })}
          </Button>
        } />
        <ul id={inventory} hidden={!showTools} className="divide-y divide-hairline/40">
        {TOOL_ROWS.map(row => {
          const appOn = rowAppOn(row, cfg ?? undefined);
          const off = botsOffCount(row, state.bots, cfg ?? undefined);
          const target = row.opens;
          return (
            <li key={row.id} data-tool-row={row.id}><SetRow title={tw(`settings.tools.row.${row.id}.title`)}
              text={<>{tw(`settings.tools.row.${row.id}.note`)}{row.perBot && <> · {off ? (off === 1 ? tw("settings.tools.botsOffOne") : tw("settings.tools.botsOff", { count: off })) : tw("settings.tools.botsOffNone")}</>}</>}
              actions={<>
                {appOn !== undefined ? <Switch className="settings-switch" checked={appOn} aria-label={tw(`settings.tools.row.${row.id}.title`)} onClick={() => flip(row, !appOn)} /> : null}
                {row.perBot ? (
                  <Button onClick={() => setOpen(row)}><span className="flex items-center gap-2"><BotFaces bots={state.bots.filter(bot => !bot.hidden)} max={3} />{tw("settings.tools.open")}</span></Button>
                ) : target ? <Button data-set-on={target.section} onClick={() => dispatch({ type: "toggleAppSettings", open: true, ...target })}>{settingsPageLabel(target.section)}</Button>
                  : <span className="text-[12.5px] text-ink-secondary">{tw("settings.tools.always")}</span>}
              </>} /></li>
          );
        })}
        </ul>
      </SetGroup>
      </SearchImagesDictationPage>
      {open ? <Sheet title={tw(`settings.tools.row.${open.id}.title`)} onClose={() => setOpen(null)}>{sheetBody(open)}</Sheet> : null}
    </div>
  );
}

export default function ToolsPage(props: SettingsPageProps) {
  return deviceGate(props.desktop, "search-settings-heading", () => <ToolsContent {...props} />);
}
