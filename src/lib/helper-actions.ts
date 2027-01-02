// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Action } from "@/state/store";
import type { Helper } from "./helpers";
import { openSettingsAddress } from "./open-settings-address";
import { parseSettingsAddress } from "./settings-address";

export function openHelper({ action }: Helper, dispatch: (action: Action) => void): boolean {
  if (action.address) {
    const address = parseSettingsAddress(action.address);
    return address?.scope === "app" && openSettingsAddress(address, { botIds: [], selectedBotId: null }, dispatch);
  }
  switch (action.dispatch.type) {
    case "showToday":
    case "showNeedsYou":
    case "showRoutines":
      dispatch({ type: action.dispatch.type });
      return true;
    case "showTeamLibrary":
      dispatch({ type: "showTeamLibrary", view: "bots" });
      return true;
    default: return false;
  }
}
