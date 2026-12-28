// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who gets the redrawn page bodies of settings-page-2 (Phone, Models, About, Overview): the desktop app with the Settings
// page switched on, the same switch as the frame around them. A phone, a browser session and a surface not known yet keep
// today's bodies, whatever the window's width. What a Cloud window may show stays each page's own rule, as today.

import { isCloudOrigin } from "./cloud-workspace";
import { knownComputer, knownSurface } from "./surface";

import { settingsFrameSwitch as settingsPageOn } from "./settings-frame";
export { SETTINGS_FRAME_KEY as SETTINGS_PAGE_SWITCH } from "./settings-frame";
export { settingsPageOn };

/** The new names (groups, notes, a bot's sections) go with the same pages: a phone, a browser session and a surface not
 *  known yet read the names they always had. */
export const newSettingsNames = (): boolean => newSettingsPages(knownSurface() === "desktop");

export function newSettingsPages(desktop: boolean | undefined, storage?: Pick<Storage, "getItem">): boolean {
  return desktop === true && (knownComputer() === true || isCloudOrigin()) && settingsPageOn(storage);
}
