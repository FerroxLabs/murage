// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { botSettingsWord } from "./bot-settings-words";
import { useStore } from "@/state/store";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { PresetProviderMark } from "../ProviderIcons";
import { EngineSignInButton } from "../EngineSignInButton";
import SubscriptionSignIn from "../SubscriptionSignIn";
import type { PublicProviderConnection } from "../../../shared/provider-connections";

export function ConnectPlanChoice({ connections, changed }: { connections: readonly PublicProviderConnection[]; changed: () => void }) {
  const { state, dispatch, refreshInstances } = useStore();
  const [dialog, setDialog] = useState<"choose" | "chatgpt" | null>(null);
  const claude = state.instances.find(instance => instance.driverKind === "claudeAgent" && instance.snapshot.state === "available");
  return <>
    <Button className="min-h-11 w-full justify-center whitespace-normal" onClick={() => setDialog("choose")}>
      <span className="flex items-center justify-center gap-2">
        <span className="flex shrink-0 gap-1"><PresetProviderMark preset="openai" size={16} /><PresetProviderMark preset="anthropic" size={16} /></span>
        <span>{botSettingsWord("alreadyPay")}</span>
      </span>
    </Button>
    {dialog && <Dialog title={dialog === "choose" ? botSettingsWord("whichPlan") : "ChatGPT"} onClose={() => setDialog(null)}>
      {dialog === "choose" ? <div className="flex flex-wrap gap-2">
        <Button onClick={() => setDialog("chatgpt")}><span className="flex items-center gap-2"><PresetProviderMark preset="openai" size={16} />ChatGPT</span></Button>
        {claude && window.muragebox?.localEngineLogin
          ? <EngineSignInButton instanceId={claude.instanceId} name="Claude" label="Claude" command={claude.install?.signInCommand} secondary onDone={() => { void refreshInstances(); changed(); }} />
          : <Button onClick={() => { setDialog(null); dispatch({ type: "toggleAppSettings", open: true, section: "engines" }); }}>
            <span className="flex items-center gap-2"><PresetProviderMark preset="anthropic" size={16} />Claude</span>
          </Button>}
      </div> : <SubscriptionSignIn connections={connections} onChanged={changed} startNow={{ plan: "chatgpt", press: 1 }} only="chatgpt" />}
    </Dialog>}
  </>;
}
