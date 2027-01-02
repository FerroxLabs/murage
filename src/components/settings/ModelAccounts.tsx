// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState } from "react";
import { CircleCheck, Laptop, Plus, type LucideIcon } from "lucide-react";
import { accountCount, asTitle, usualModelLine, type SettingsAccount } from "@/lib/settings-accounts";
import { sw } from "@/lib/settings-words";
import type { SignInPreset } from "../../../shared/provider-connections";
import { useStore } from "@/state/store";
import { owedSettingsLines } from "@/lib/deletion-notes";
import { EngineBlock, shellEnvironmentLine } from "../EnginesSettings";
import { ModelsSettings } from "../ModelsSettings";
import { useSetupView } from "../FirstRunChrome";
import { connectionMark, FluxMark, InstanceProviderMark, PresetProviderMark } from "../ProviderIcons";
import { PartSlot, PartsHost } from "../SettingsPrimitives";
import { Button } from "../ui/Button";
import { RowMark, SetGroup, SetRow } from "./SettingRows";
import { StateBlock } from "./StateBlock";
import { FluxPointer } from "./FluxCard";
import { useAccounts } from "./use-accounts";

export function AccountMark({ account, size = 18 }: { account: SettingsAccount; size?: number }) {
  const { mark } = account;
  if (mark.kind === "flux") return <FluxMark size={size} className="flux-account-mark" />;
  if (mark.kind === "computer") return <Laptop size={size} />;
  if (mark.kind === "engine") return <InstanceProviderMark instance={mark.instance} size={size} />;
  const preset = connectionMark(mark.preset);
  return preset ? <PresetProviderMark preset={preset} size={size} /> : <span className="[font:var(--lk-t-strong)]">{account.name.slice(0, 1).toUpperCase()}</span>;
}

/** The state block names one account, so it wears that account's own mark. */
const markIcon = (account: SettingsAccount) => (() => <AccountMark account={account} size={account.mark.kind === "flux" ? 20 : 22} />) as unknown as LucideIcon;

export function ModelAccounts() {
  const { state } = useStore();
  const [available, setAvailable] = useState<SignInPreset[]>([]);
  const { accounts: all, connections, loading, known, settled, fluxStatus } = useAccounts();
  const accounts = all.filter(row => row.engines.length || controlsPlan(row));
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [signIn, setSignIn] = useState<{ plan: SignInPreset; press: number } | null>(null);
  const presses = useRef(0);
  const page = useRef<HTMLDivElement>(null);
  const toggle = (id: string) => { setSignIn(null); setOpen((now) => (now === id ? null : id)); };
  const fix = (pressed: SettingsAccount) => {
    const account = signsInOnCard(pressed) ? grokCard! : pressed;
    const plan = account.signIn;
    setSignIn(plan && { plan, press: ++presses.current });
    setOpen(grok.includes(account) ? grok[0]!.id : account.id);
    // The row may hold several accounts. Focus the steps for the selected one.
    requestAnimationFrame(() => {
      const controls = [...(page.current?.querySelectorAll<HTMLElement>("[data-account-method]") ?? [])].find(each => each.dataset.accountMethod === account.id);
      const target = controls?.querySelector<HTMLElement>("[data-engine-fix-target]") ?? controls;
      (target?.querySelector<HTMLElement>("button:not(:disabled), a[href], input") ?? target)?.focus();
    });
  };

  // Keep the payer checks and repairs independent even when they share one row.
  const grok = accounts.filter(row => row.connections.some(c => c.preset === "supergrok" || c.preset === "xai") ||
    row.engines.some(engine => engine.driverKind === "grok" || engine.driverKind === "grokAgent"));
  // The card that moves bots to Grok's own program signs in to it: while it is there, it holds the one sign-in button.
  const move = useSetupView().view?.grokMove;
  const grokCard = move?.users.length ? grok.find(row => row.connections.some(c => c.preset === "supergrok")) : undefined;
  const signsInOnCard = (row: SettingsAccount) => Boolean(grokCard && (row === grokCard ? row.signIn : row.engines.some(engine => engine.instanceId === move?.instanceId)));
  const first = accounts.find(row => row.needsYou) ?? accounts.find(row => row.fix && row.signIn);
  const ready = accounts.filter((each) => each.ready).length;
  const allClear = settled && !shellEnvironmentLine(state.shellEnvironment) && !owedSettingsLines(state.owedNote).length
    && !accounts.some(row => row.engines.some(({ snapshot }) => snapshot.setupAction === "repair" || snapshot.authUnverified));
  const plansLeft = available.filter((plan) => !accounts.some((each) => controlsPlan(each) === plan ||
    plan === "supergrok" && each.engines.some(engine => engine.driverKind === "grokAgent")));

  return (
    <PartsHost>
      <ModelsSettings split signInNow={signIn} onAvailable={setAvailable} />
      <div ref={page} data-model-accounts="" className="flex min-w-0 flex-col gap-5">
        {loading ? <StateBlock checking icon={CircleCheck} title={sw("settings.models.checkingAll")} />
          : first ? (
            <StateBlock tone="warn" icon={markIcon(first)} title={asTitle(first.line)}
              text={[usualModelLine(first), ready > 0 && accountCount("otherReady", ready)].filter(Boolean).join(" ")}
              primary={signsInOnCard(first) && open === grok[0]!.id ? undefined : <Button kind="primary" onClick={() => fix(first)}>{first.fix!.name}</Button>}
              hint={opensBrowser(first) ? sw("settings.models.opensBrowser") : undefined} />
          ) : (
            <StateBlock icon={CircleCheck} title={ready > 0 ? accountCount("ready", ready) : sw(known ? "settings.ai.noPlans" : "settings.models.unread")}
              text={ready > 0 ? (allClear ? sw("settings.models.readyText") : undefined) : known ? sw("settings.ai.planNext") : undefined}
              primary={ready === 0 && connections && plansLeft.length > 0 && !adding ? <Button kind="primary" icon={Plus} onClick={() => setAdding(true)}>{sw("settings.models.addAccount")}</Button> : undefined} />
          )}

        <PartSlot id="models.said" />
        {fluxStatus?.configured === false && !fluxStatus.conflict && <FluxPointer />}
        <SetGroup title={sw("settings.models.yours")} aside={plansLeft.length > 0 && (ready > 0 || first || adding) && <Button icon={Plus} aria-expanded={adding} onClick={() => setAdding((now) => !now)}>{sw("settings.models.addAnother")}</Button>}>
          {adding && plansLeft.length > 0 && (
            <div className="flex flex-col gap-4 p-4">
              {plansLeft.map((plan) => <PartSlot key={plan} id={`models.signin.${plan}`} />)}
            </div>
          )}
          {accounts.map((row) => {
            if (grok.includes(row) && row !== grok[0]) return null;
            const grouped = row === grok[0] && grok.length > 1;
            const account = grouped ? { ...row, name: "Grok", bots: grok.flatMap(item => item.bots), fix: null,
              line: [...new Set(grok.map(item => item.line))].join(" · ") } : row;
            const expanded = open === account.id;
            return (
              <div key={account.id} data-account={account.id}>
                <SetRow mark={<RowMark><AccountMark account={account} /></RowMark>} title={account.name} text={account.line}
                  onOpen={() => toggle(account.id)} expanded={expanded}
                  value={account.bots.length > 0 && !(account.fix && !expanded) ? accountCount("usedBy", account.bots.length) : undefined}
                  actions={account.fix && !expanded ? <Button aria-label={account.fix.name} onClick={() => fix(account)}>{account.fix.label}</Button> : undefined}>
                  {expanded && <div data-account-controls="" data-account-method={grouped ? undefined : account.id} tabIndex={-1} className="flex flex-col gap-4 outline-none">{grouped ? grok.map(item => <section key={item.id} className="space-y-2">
                    <h3 className="font-medium">{item.name} · {item.line}</h3>
                    {item.fix && !signsInOnCard(item) && <Button aria-label={item.fix.name} onClick={() => fix(item)}>{item.fix.label}</Button>}
                    <div data-account-method={item.id} tabIndex={-1} className="space-y-2">
                      <Controls account={item} signInOnCard={signsInOnCard(item)} />
                    </div>
                  </section>) : <Controls account={account} />}</div>}
                </SetRow>
              </div>
            );
          })}
        </SetGroup>
      </div>
    </PartsHost>
  );
}

/** Murage starts this sign-in itself; a Grok plan signs in with Grok's own program, from the row's own card. */
const opensBrowser = (account: SettingsAccount) => account.signIn === "chatgpt" ? account.signIn : null;

/** The plan this row signs in to (ChatGPT, Grok), when it has one. */
function controlsPlan(account: SettingsAccount): SignInPreset | null {
  const preset = account.connections[0]?.preset;
  return preset === "chatgpt" || preset === "supergrok" ? preset : null;
}

/** One account's own controls, each the component today's page has. */
function Controls({ account, signInOnCard }: { account: SettingsAccount; signInOnCard?: boolean }) {
  const plan = controlsPlan(account);
  return (
    <>
      {plan && <PartSlot id={`models.signin.${plan}`} />}
      {account.connections.map((connection) => (
        <div key={connection.id} className="flex flex-col gap-4">
          <PartSlot id={`models.connection.${connection.id}`} />
        </div>
      ))}
      {account.engines.map((engine) => <EngineBlock key={engine.instanceId} instance={engine} inRow={account.engines.length === 1} signInOnCard={signInOnCard} />)}
    </>
  );
}
