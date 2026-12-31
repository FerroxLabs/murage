// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { sw } from "@/lib/settings-words";
import type { Bot } from "@/state/store";
import { ModelPicker } from "../ModelPicker";
import { Dialog } from "../ui/Dialog";
import { Select } from "../ui/Field";
import { FormRow } from "../ui/FormRow";

export function AccountReliefAction({ bots, label }: { bots: readonly Bot[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [botId, setBotId] = useState("");
  const bot = bots.find((item) => item.id === botId);
  const title = label ?? sw("settings.usagePage.anotherAccount");
  const chooseBot = sw("settings.chooser.label");
  return <>
    <button className="lk-btn self-start" data-kind="quiet" type="button" onClick={() => { setBotId(bots.length === 1 ? bots[0]!.id : ""); setOpen(true); }}>{title}</button>
    {open && <Dialog title={title} onClose={() => setOpen(false)}>
      {(bots.length > 1 || !bot) && <FormRow label={chooseBot} htmlFor="another-account-bot">
        <Select id="another-account-bot" label={chooseBot} value={bot?.id ?? ""} onChange={(event) => setBotId(event.target.value)}>
          <option value="" disabled>{chooseBot}</option>
          {bots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormRow>}
      {bot && <ModelPicker key={bot.id} bot={bot} label={bot.name} contained initiallyOpen onOpenChange={(visible) => { if (!visible) setOpen(false); }} />}
    </Dialog>}
  </>;
}
