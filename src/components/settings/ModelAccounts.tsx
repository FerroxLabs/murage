// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Models & engines, redrawn (settings-page-2 DESIGN.md sections 2 and 6, picture 07): what needs the owner now, one row for
// each account with its own controls behind it, and the rare parts under More. ModelsSettings is hosted once and sends each
// piece to a slot here, so every control is the one today's page has. ModelsPage decides who gets it.
import { useEffect, useRef, useState } from "react";
import { CircleCheck, Laptop, Plus, type LucideIcon } from "lucide-react";
import { t } from "@/lib/i18n";
import { effortLabel } from "@/lib/effort-label";
import { creditFromHealth } from "@/lib/flux-credit";
import { routeState } from "@/lib/route-state";
import { accountCount, asTitle, usualModelLine, type SettingsAccount } from "@/lib/settings-accounts";
import type { SettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { owedSettingsLines } from "@/lib/deletion-notes";
import type { SignInPreset } from "../../../shared/provider-connections";
import { ClaudeAccountsSettings } from "../ClaudeAccountsSettings";
import { EngineBlock, EnginesSettings, HiddenEngines, engineNotInstalled, shellEnvironmentLine } from "../EnginesSettings";
import { ModelsSettings } from "../ModelsSettings";
import { PasteKeys } from "../PasteKeys";
import { FuigoMark, InstanceProviderMark, PresetProviderMark } from "../ProviderIcons";
import { PartSlot, PartsHost } from "../SettingsPrimitives";
import { useEngineHealthAnswer } from "../today/use-engine-health";
import { Button } from "../ui/Button";
import { SetInAdvancedLine } from "./PageCards";
import { NewBotEffortRow } from "./rows/BotRows";
import { RowMark, SetFold, SetGroup, SetRow } from "./SettingRows";
import { StateBlock } from "./StateBlock";
import { useAccounts } from "./use-accounts";
import { routeConnectionFor, useModelsKeyConnections } from "../use-models-key";

const FLUX_HOME = "https://flux.ferroxlabs.com";
/** The old key editors ModelsSettings always offers; each stands in its account's row, or under Add a key without one. */
const OLD_KEYS = ["opencode", "legacy-openai-image", "legacy-xai", "legacy-openai-compatible"] as const;
const PRESET_MARK = { chatgpt: "openai", supergrok: "xai", openai: "openai", anthropic: "anthropic", openrouter: "openrouter", deepseek: "deepseek", mistral: "mistral", xai: "xai", google: "google" } as const;

export function AccountMark({ account, size = 18 }: { account: SettingsAccount; size?: number }) {
  const { mark } = account;
  if (mark.kind === "flux") return <FuigoMark size={size} />;
  if (mark.kind === "computer") return <Laptop size={size} />;
  if (mark.kind === "engine") return <InstanceProviderMark instance={mark.instance} size={size} />;
  const preset = PRESET_MARK[mark.preset as keyof typeof PRESET_MARK];
  return preset ? <PresetProviderMark preset={preset} size={size} /> : <span className="[font:var(--lk-t-strong)]">{account.name.slice(0, 1).toUpperCase()}</span>;
}

/** The state block names one account, so it wears that account's own mark. */
const markIcon = (account: SettingsAccount) => (() => <AccountMark account={account} size={22} />) as unknown as LucideIcon;

/** How many engines Settings hides, or null while nobody knows. */
function useHiddenCount(instances: readonly InstanceInfo[]): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void api("/api/instances/hidden").then((body: { instances?: unknown[] } | undefined) => { if (live) setCount(Array.isArray(body?.instances) ? body.instances.length : null); }, () => { if (live) setCount(null); });
    return () => { live = false; };
  }, [instances]);
  return count;
}

export function ModelAccounts({ mode, arrival }: { mode: SettingsMode; arrival: string | null }) {
  const { state, refreshInstances } = useStore();
  const { accounts, loading, known, settled } = useAccounts();
  const advanced = mode === "advanced";
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [signIn, setSignIn] = useState<{ plan: SignInPreset; press: number } | null>(null);
  const presses = useRef(0);
  const page = useRef<HTMLDivElement>(null);
  const claude = accounts.find((each) => each.engines.some((engine) => engine.driverKind === "claudeAgent"));

  const openCode = accounts.find((each) => each.engines.some((engine) => engine.driverKind === "opencodeGo"));

  // A link or a search result: the place it names opens. The folds under More do the same for their own.
  useEffect(() => {
    if (arrival === "models-heading") setAdding(true);
    else if (arrival === "flux-router-key") setOpen("flux");
    else if (arrival === "local-models-heading") setOpen("computer");
    else if (arrival === "existing-keys-heading" && openCode) setOpen(openCode.id);
    else if (arrival === "claude-accounts-heading" && claude) setOpen(claude.id);
  }, [arrival, claude?.id, openCode?.id]);

  const toggle = (id: string) => { setSignIn(null); setOpen((now) => (now === id ? null : id)); };
  const fix = (account: SettingsAccount) => {
    if (account.fix?.action === "addCredit") { window.open(FLUX_HOME, "_blank", "noopener,noreferrer"); return; }
    setSignIn(account.signIn && { plan: account.signIn, press: ++presses.current });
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
  const needs = accounts.filter((each) => each.needsYou);
  const first = needs[0];
  const ready = accounts.filter((each) => each.ready).length;
  const inUse = (engine: InstanceInfo) => accounts.some((each) => each.needsYou && each.engines.includes(engine));
  const keyed = useModelsKeyConnections(state.instances), credit = creditFromHealth(useEngineHealthAnswer());
  const engines = state.instances.filter((each) => !engineNotInstalled(each)).map((instance) => ({ instance, route: routeState(null, instance, routeConnectionFor(instance, keyed), credit) }));
  const trouble = engines.some(({ instance, route }) => route.state === "repair" || (route.state === "install" && inUse(instance))) || shellEnvironmentLine(state.shellEnvironment) !== null || owedSettingsLines(state.owedNote).length > 0;
  const hidden = useHiddenCount(state.instances);
  const effort = state.config?.newBots?.effort;
  const placed = new Set(accounts.flatMap((each) => [...each.connections.map(({ id }) => id),  ...(each === openCode ? ["opencode"] : [])]));
  const plansLeft = (["chatgpt", "supergrok"] as const).filter((plan) => !accounts.some((each) => controlsPlan(each) === plan));

  return (
    <PartsHost>
      <ModelsSettings split signInNow={signIn} />
      <div ref={page} data-model-accounts="" className="flex min-w-0 flex-col gap-5">
        {loading ? <StateBlock checking icon={CircleCheck} title={sw("settings.models.checkingAll")} />
          : first ? (
            <StateBlock tone="warn" icon={markIcon(first)} title={asTitle(first.line)}
              text={[usualModelLine(first), ready > 0 && accountCount("otherReady", ready)].filter(Boolean).join(" ")}
              primary={<Button kind="primary" onClick={() => fix(first)}>{first.fix!.name}</Button>}
              hint={first.signIn ? sw("settings.models.opensBrowser") : undefined} />
          ) : (
            <StateBlock icon={CircleCheck} title={ready > 0 ? accountCount("ready", ready) : sw(known ? "settings.models.noneReady" : "settings.models.unread")}
              text={ready > 0 ? (settled ? sw("settings.models.readyText") : undefined) : known ? sw("settings.models.noneReadyText") : undefined}
              primary={ready === 0 ? <Button kind="primary" icon={Plus} onClick={() => setAdding(true)}>{sw("settings.models.addAccount")}</Button> : undefined} />
          )}

        <PartSlot id="models.said" />
        <SetGroup title={sw("settings.models.yours")} aside={<Button icon={Plus} aria-expanded={adding} onClick={() => setAdding((now) => !now)}>{sw("settings.models.addAnother")}</Button>}>
          {adding && (
            <div id="models-heading" className="flex flex-col gap-4 p-4">
              {plansLeft.map((plan) => <PartSlot key={plan} id={`models.signin.${plan}`} />)}
              <PartSlot id="models.add" />
              <p className="text-ink-secondary [font:var(--lk-t-meta)]">{sw("settings.models.addEngine")}</p>
            </div>
          )}
          {accounts.map((row) => {
            if (grok.includes(row) && row !== grok[0]) return null;
            const grouped = row === grok[0] && grok.length > 1;
            const account = grouped ? { ...row, name: "Grok", bots: grok.flatMap(item => item.bots), fix: null,
              line: [...new Set(grok.map(item => item.line))].join(" · ") } : row;
            const opens = account.id !== "computer" || advanced;
            const expanded = open === account.id && opens;
            return (
              <div key={account.id} data-account={account.id}>
                <SetRow id={account.id === "computer" ? "local-models-heading" : account === claude && advanced ? "claude-accounts-heading" : undefined}
                  mark={<RowMark><AccountMark account={account} /></RowMark>} title={account.name} text={account.id !== "computer" || !advanced ? account.line : account.ready ? `${account.line} · ${sw("settings.models.serversEdit")}` : account.line === sw("settings.models.serversNone") ? `${account.line} ${sw("settings.models.serversAdd")}` : account.line}
                  onOpen={opens ? () => toggle(account.id) : undefined} expanded={opens ? expanded : undefined}
                  value={account.bots.length > 0 && !(account.fix && !expanded) ? accountCount("usedBy", account.bots.length) : undefined}
                  actions={account.fix && !expanded ? <Button aria-label={account.fix.name} onClick={() => fix(account)}>{account.fix.label}</Button> : undefined}>
                  {expanded && <div data-account-controls="" data-account-method={grouped ? undefined : account.id} tabIndex={-1} className="flex flex-col gap-4 outline-none">{grouped ? grok.map(item => <section key={item.id} className="space-y-2">
                    <h3 className="font-medium">{item.name} · {item.line}</h3>
                    {item.fix && <Button aria-label={item.fix.name} onClick={() => fix(item)}>{item.fix.label}</Button>}
                    <div data-account-method={item.id} tabIndex={-1} className="space-y-2">
                      <Controls account={item} advanced={advanced} onChanged={refreshInstances} />
                    </div>
                  </section>) : <Controls account={account} advanced={advanced} onChanged={refreshInstances} />}</div>}
                </SetRow>
              </div>
            );
          })}
        </SetGroup>

        <SetGroup title={sw("settings.phone.more")}>
          {advanced && (
            <SetFold id="new-bot-effort-heading" title={sw("settings.models.effort")} value={effort ? effortLabel(effort) : sw("settings.models.effortDefault")} holds={["new-bot-effort-heading"]} arrival={arrival}>
              <NewBotEffortRow />
            </SetFold>
          )}
          <SetFold id="paste-any-keys" title={t("settings.l4.addKey.title")} value={sw("settings.models.addKeyValue")} holds={["paste-any-keys", ...(openCode ? [] : ["existing-keys-heading"])]} arrival={arrival}>
            <div className="flex flex-col gap-4">
              <PasteKeys />
              {advanced && <div id={openCode ? undefined : "existing-keys-heading"}>{OLD_KEYS.filter((key) => !placed.has(key)).map((key) => <PartSlot key={key} id={`models.old-key.${key}`} />)}</div>}
            </div>
          </SetFold>
          <SetFold id="engines-heading" title={t("settings.l4.engines.title")} value={sw("settings.models.enginesValue", { n: engines.filter(({ route }) => route.state === "ready" || route.state === "lowCredit" || route.state === "creditUnknown").length })}
            holds={["engines-heading", "engine-command-lines-heading", ...(claude ? [] : ["claude-accounts-heading"])]} arrival={arrival} open={trouble}>
            <div className="flex flex-col gap-4">
              <EnginesSettings />
              {advanced && !claude && <div id="claude-accounts-heading"><PartSlot id="models.claude-accounts" /></div>}
              {advanced && <div id="engine-command-lines-heading"><PartSlot id="models.command-lines" /></div>}
            </div>
          </SetFold>
          {advanced && (
            <SetFold id="model-catalogs-heading" title={sw("settings.models.lists")} value={sw("settings.models.listsValue")} holds={["model-catalogs-heading"]} arrival={arrival}>
              <PartSlot id="models.catalogs" />
            </SetFold>
          )}
          {/* A hidden engine is out of every list, so the way back is in both modes, as today. */}
          <SetFold title={sw("settings.models.hidden")} value={hidden === null ? undefined : hidden === 0 ? sw("settings.models.hiddenNone") : String(hidden)}>
            {hidden === 0 ? <p className="text-ink-secondary [font:var(--lk-t-body)]">{sw("settings.models.hiddenText")}</p> : <HiddenEngines />}
          </SetFold>
        </SetGroup>
        {!advanced && <SetInAdvancedLine count={1} focusTarget={() => document.querySelector<HTMLElement>("#new-bot-effort-heading button")} />}
      </div>
    </PartsHost>
  );
}

/** The plan this row signs in to (ChatGPT, Grok), when it has one. */
function controlsPlan(account: SettingsAccount): SignInPreset | null {
  const preset = account.connections[0]?.preset;
  return preset === "chatgpt" || preset === "supergrok" ? preset : null;
}

/** One account's own controls, each the component today's page has. */
function Controls({ account, advanced, onChanged }: { account: SettingsAccount; advanced: boolean; onChanged: () => Promise<void> }) {
  const plan = controlsPlan(account);
  if (account.id === "flux") return <PartSlot id="models.flux" />;
  if (account.id === "computer") return <PartSlot id="models.local-servers" />;
  return (
    <>
      {plan && <PartSlot id={`models.signin.${plan}`} />}
      {account.connections.map((connection) => (
        <div key={connection.id} className="flex flex-col gap-4">
          <PartSlot id={`models.connection.${connection.id}`} />
          {advanced && connection.legacy && <PartSlot id={`models.old-key.${connection.id}`} />}
        </div>
      ))}
      {account.engines.map((engine) => <EngineBlock key={engine.instanceId} instance={engine} />)}
      {advanced && account.engines.some((engine) => engine.driverKind === "opencodeGo") && <div id="existing-keys-heading"><PartSlot id="models.old-key.opencode" /></div>}
      {advanced && account.engines.some((engine) => engine.driverKind === "claudeAgent") && <ClaudeAccountsSettings onChanged={onChanged} />}
    </>
  );
}
