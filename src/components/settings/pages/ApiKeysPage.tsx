// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { useStore } from "@/state/store";
import { browsableBots } from "@/lib/settings-shell-bots";
import { KeyRound } from "lucide-react";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { setSettingsMode } from "@/lib/settings-mode";
import { ModelsSettings } from "../../ModelsSettings";
import { PasteKeys } from "../../PasteKeys";
import { PartSlot, PartsHost } from "../../SettingsPrimitives";
import { PageCards } from "../PageCards";
import { SetFold, SetGroup, SetRow } from "../SettingRows";
import { StateBlock } from "../StateBlock";
import type { PublicProviderConnection } from "../../../../shared/provider-connections";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";

export default function ApiKeysPage(props: SettingsPageProps) {
  const [focusId, setFocusId] = useState<string | null>(null);
  const replaceExisting = (id: string) => {
    setFocusId(id);
    if (props.mode === "simple") setSettingsMode("advanced");
  };
  return deviceGate(modelsLive(props), "models-heading", () => <PartsHost>
    <ModelsSettings split focusExistingKey={focusId ? { id: focusId, onFocused: () => setFocusId(null) } : undefined}>
      {connections => <Keys {...props} connections={connections} replaceExisting={replaceExisting} />}
    </ModelsSettings>
  </PartsHost>);
}

function Keys({ mode, anchor, connections, replaceExisting }: SettingsPageProps & {
  connections: PublicProviderConnection[] | null | undefined;
  replaceExisting: (id: string) => void;
}) {
  const { state } = useStore();
  const bots = browsableBots(state.bots);
  const [open, setOpen] = useState<string | null>(null);
  const keys = connections?.filter(row => !row.signIn && row.preset !== "flux" && row.preset !== "chatgpt" && row.preset !== "supergrok");
  const refused = keys?.find(row => row.keyRejected);
  return <>
    <StateBlock icon={KeyRound} checking={connections === undefined} tone={refused ? "warn" : undefined}
      title={refused ? `${refused.label} · ${sw("settings.ai.refused")}` : keys ? sw("settings.ai.saved", { n: keys.length }) : sw(connections === null ? "settings.models.unread" : "settings.models.checking")}
      text={sw(refused ? "settings.ai.replaceAction" : "settings.models.addKeyValue")} />
    <PartSlot id="models.said" />
    <PageCards mode={mode} connections={connections} cards={[
      aiCard("models.paste-keys", () => <div className="lk-card p-4"><PasteKeys /></div>),
      aiCard("models.providers", () => <>
        <SetGroup title={sw("settings.ai.heading")}>
          {keys?.map(row => {
            const users = bots.filter(bot => bot.modelSelection.connectionId === row.id ||
              bot.tasks?.some(task => task.modelSelection?.connectionId === row.id)).map(bot => bot.name);
            const names = users.length ? sw("settings.ai.usedBy", { names: users.join(", ") }) : sw("settings.ai.unused");
            const expanded = open === row.id;
            return <SetRow key={row.id} title={row.label} expanded={expanded} onOpen={() => setOpen(expanded ? null : row.id)}
              text={row.keyRejected ? <span role="status" data-refused-connection={row.id}>
                <strong className="text-ink">{sw("settings.ai.refused")}</strong> · {names}
              </span> : names}
              actions={row.legacy ? <button type="button" id={`replace-${row.id}`} className="min-h-11 px-3 text-ink focus-visible:outline"
                aria-label={sw("settings.ai.replaceName", { name: row.label })}
                onClick={() => replaceExisting(row.id)}>
                {sw("settings.ai.replaceAction")}
              </button> : <PartSlot id={`models.replace.${row.id}`} />}>
              {expanded && <PartSlot id={`models.connection.${row.id}`} />}
            </SetRow>;
          })}
          <SetFold title={sw("settings.models.addAnother")} arrival={anchor} holds={["models-heading"]}>
            <PartSlot id="models.add" />
          </SetFold>
        </SetGroup>
      </>),
      aiCard("models.existing-keys", () => <SetGroup title={sw("settings.l1.card.models.existing-keys")}>
        <PartSlot id="models.old-key.opencode" card />
        {keys?.filter(row => row.legacy).map(row => <PartSlot key={row.id} id={`models.old-key.${row.id}`} card />)}
      </SetGroup>),
    ]} />
  </>;
}
