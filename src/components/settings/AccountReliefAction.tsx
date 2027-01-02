// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { sharesName } from "@/lib/duplicate-bot-names";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { useStore, type Bot } from "@/state/store";
import { ModelPicker } from "../ModelPicker";
import { Dialog } from "../ui/Dialog";
import { Select } from "../ui/Field";
import { FormRow } from "../ui/FormRow";
import { useKeptChats } from "./settings-problems";

export function AccountReliefAction({ bots, label }: { bots: readonly Bot[]; label?: string }) {
  const { state, dispatch } = useStore();
  const [open, setOpen] = useState(false);
  const [botId, setBotId] = useState("");
  const bot = bots.find((item) => item.id === botId);
  const { keeps, saved } = useKeptChats(bot);
  const title = label ?? sw("settings.usagePage.anotherAccount");
  const chooseBot = sw("settings.chooser.label");
  // The list of bots tells namesakes apart and leads to each one's own page.
  if (sharesName(bots, state.bots)) return <button className="lk-btn self-start" data-kind="quiet" type="button"
    onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "browseBots" })}>{t("settings.page.browseBots")}</button>;
  return <>
    <button className="lk-btn self-start" data-kind="quiet" type="button" onClick={() => { setBotId(bots.length === 1 ? bots[0]!.id : ""); setOpen(true); }}>{title}</button>
    {open && <Dialog title={title} onClose={() => setOpen(false)}>
      {(bots.length > 1 || !bot) && <FormRow label={chooseBot} htmlFor="another-account-bot">
        <Select id="another-account-bot" label={chooseBot} value={bot?.id ?? ""} onChange={(event) => setBotId(event.target.value)}>
          <option value="" disabled>{chooseBot}</option>
          {bots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormRow>}
      {keeps && <p data-own-chats className="mb-3 text-sm text-ink-secondary">{keeps}</p>}
      {bot && <ModelPicker key={bot.id} bot={bot} onSaved={saved} label={bot.name} contained initiallyOpen onOpenChange={(visible) => { if (!visible) setOpen(false); }} />}
    </Dialog>}
  </>;
}
