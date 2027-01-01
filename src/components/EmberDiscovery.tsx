// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { payerOf } from "@/lib/provider-model-picker";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { SetupAgentReading, SetupView } from "../../shared/setup";
import { useStore, type Bot } from "@/state/store";
import { word } from "@/lib/ember-start";
import { engineRowTitle } from "@/lib/first-run-detect";
import { localeCode, t } from "@/lib/i18n";
import { Dialog } from "./ui/Dialog";
import { EngineSignInButton } from "./EngineSignInButton";
import { forgetSetupView } from "./FirstRunChrome";
import FluxWordmark from "./FluxWordmark";
import { ComputerMark, ProviderMark } from "./ProviderIcons";

export function EmberDiscovery({ bot, view, name, paid, changed }: { bot: Bot; view: SetupView; name: string; paid: () => void; changed?: () => void }) {
  const { state, dispatch } = useStore();
  const [open, show] = useState(false);
  const [query, search] = useState("");
  const pick = bot.modelSelection;
  const flux = view.fluxReady && payerOf(bot.modelSelection, state.instances, []) === "flux";
  const found = [...view.agents, ...view.signedOutAgents].filter(row => row.installed);
  const ready = view.agents.find(row => row.id === pick.instanceId);
  const checking = !flux && !ready && (view.pendingAgents?.includes(pick.instanceId) || !found.length && view.pendingAgents?.length);
  const current = checking ? undefined : ready ?? found[0];
  const count = found.length;
  const title = (row: SetupAgentReading) => row.driverKind === "codex" ? "ChatGPT" : engineRowTitle(row).replace(/^Claude Code$/, "Claude").replace(/^Codex$/, "ChatGPT");
  const a = current ? title(current) : "";
  const instance = (row: SetupAgentReading) => state.instances.find(i => i.instanceId === row.id);
  const mark = (row: SetupAgentReading) => {
    const driver = instance(row)?.driverKind ?? row.driverKind;
    return driver && ["grok", "grokAgent", "claudeAgent", "codex"].includes(driver)
      ? <ProviderMark driverKind={driver} size={19} /> : <ComputerMark size={19} />;
  };
  const signIn = (row: SetupAgentReading) => <EngineSignInButton instanceId={row.id} name={title(row)}
    command={row.signInCommand} label={word("spTab")} onDone={forgetSetupView} />;
  const more = () => show(true);
  const details = checking ? t("jobConnect.check") : flux ? word("dFlux") : !current ? word("dNone") : !ready ? word("dOut", { a })
    : count <= 1 ? word("dOne", { a })
    : count > 4 ? <>{word("dMany", { k: count, l: new Intl.ListFormat(localeCode()).format(found.slice(0, 3).map(title)) })} <button onClick={more}>{word("dAll")}</button></>
    : word("dFew", { a }).split("{m}").map((part, i) => i ? <span key={i}><button onClick={more}>{word("dMore", { k: count - 1 })}</button>{part}</span> : part);
  return <>
    {(ready || flux) && <button className="ember-ai" aria-label={word("ai")} onClick={more}>
      {flux ? <FluxWordmark height={16} /> : <>{ready && mark(ready)}{a}</>}<ChevronDown size={14} />
    </button>}
    <div className="ember-found">
      <span className="marks" aria-hidden>{!flux && found.slice(0, 4).map((row, i) =>
        <i key={row.id} style={{animationDelay:i * 160 + "ms"}}>{mark(row)}</i>)}</span>
      <div aria-live="polite">
        {name && word("meet", { n: name })} {details}
        {current && !ready && !flux && signIn(current)}
        {(current || flux) && <small>{word("dNote")} <button onClick={paid}>{word("payLink")}</button></small>}
      </div>
    </div>
    {open && <Dialog title={word("ai")} onClose={() => { show(false); search(""); }}>
      {count > 4 && <input className="w-full rounded-xl bg-inset p-3" aria-label={word("search")} placeholder={word("search")} value={query} onChange={e => search(e.target.value)} />}
      {found.filter(row => title(row).toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(row => {
        const model = instance(row)?.models.default;
        const out = view.signedOutAgents.includes(row);
        return <div key={row.id} className="flex items-center gap-3">
          <button disabled={out || !model || bot.busy} aria-pressed={row.id === ready?.id}
            className="flex min-h-11 flex-1 items-center gap-2 text-start hover:underline" onClick={() => {
              if (model && row.id !== ready?.id) {
                changed?.();
                dispatch({ type: "setModel", botId: bot.id, threadId: bot.threadId, selection: { instanceId: row.id, model } });
              }
              show(false);
            }}>{mark(row)}{title(row)}</button>
          {out && signIn(row)}
        </div>;
      })}
      <button className="min-h-11 underline" onClick={paid}>{word("payLink")}</button>
    </Dialog>}
  </>;
}
