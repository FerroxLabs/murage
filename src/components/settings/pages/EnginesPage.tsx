// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { Cpu } from "lucide-react";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { EnginesSettings, HiddenEngines, engineNotInstalled, shellEnvironmentLine } from "../../EnginesSettings";
import { ModelsSettings } from "../../ModelsSettings";
import { PartSlot, PartsHost } from "../../SettingsPrimitives";
import { creditFromHealth } from "@/lib/flux-credit";
import { routeState } from "@/lib/route-state";
import { useEngineHealthAnswer } from "../../today/use-engine-health";
import { routeConnectionFor, useModelsKeyConnections } from "../../use-models-key";
import { EnginesReadout } from "../EnginesReadout";
import { PageCards } from "../PageCards";
import { SetFold, SetGroup } from "../SettingRows";
import { StateBlock } from "../StateBlock";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";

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

export default function EnginesPage(props: SettingsPageProps) {
  const live = modelsLive(props);
  if (live === false) return <div id="engines-heading"><EnginesReadout />{deviceGate(false, "engine-command-lines-heading", () => null)}</div>;
  return deviceGate(live, "engines-heading", () => <InstalledEngines {...props} />);
}

function InstalledEngines({ mode }: SettingsPageProps) {
  const { state } = useStore();
  const keyed = useModelsKeyConnections(state.instances), credit = creditFromHealth(useEngineHealthAnswer());
  const engines = state.instances.filter((each) => !engineNotInstalled(each)).map((instance) => ({ instance, route: routeState(null, instance, routeConnectionFor(instance, keyed), credit) }));
  const hidden = useHiddenCount(state.instances);
  const attention = engines.find(({ route }) => route.fix) ?? engines.find(({ route }) => route.state === "checking");
  const ready = engines.filter(({ route }) => route.state === "ready" || route.state === "lowCredit").length;
  return <PartsHost>
    <StateBlock icon={Cpu} tone={attention ? "warn" : undefined}
      title={attention?.route.line ?? (ready ? sw("settings.models.enginesValue", { n: ready }) : sw("settings.models.noneReady"))}
      text={attention?.route.fix?.label ?? shellEnvironmentLine(state.shellEnvironment) ?? sw("settings.ai.engineNext")} />
    <ModelsSettings split>{connections => <PageCards mode={mode} connections={connections} cards={[
      aiCard("models.engines", () => <>
        <EnginesSettings />
        <SetGroup title={sw("settings.phone.more")}>
          <SetFold title={sw("settings.models.hidden")} value={hidden === null ? undefined : hidden === 0 ? sw("settings.models.hiddenNone") : String(hidden)}>
            {hidden === 0 ? <p className="text-ink-secondary [font:var(--lk-t-body)]">{sw("settings.models.hiddenText")}</p> : <HiddenEngines />}
          </SetFold>
        </SetGroup>
      </>),
      aiCard("models.command-lines", () => <PartSlot id="models.command-lines" />),
      aiCard("models.catalogs", () => <SetGroup title={sw("settings.models.lists")}>
        <PartSlot id="models.catalogs" />
      </SetGroup>),
    ]} />}</ModelsSettings>
  </PartsHost>;
}
