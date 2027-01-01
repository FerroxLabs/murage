// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import helpers from "../data/helpers.json";
import { cloudCardBlocked } from "./cloud-settings";
import { localDay, type HelperRecord } from "./helpers-record";
import { parseSettingsAddress } from "./settings-address";
import { resolveSettingsCard } from "./settings-card-registry";
import type { SettingsMode } from "./settings-mode";
import { isAdvancedOnlyCard } from "./settings-simple-cards";

export type Helper = typeof helpers[number];
export interface HelperFacts {
  startedAt: number;
  quietUntil: number;
  setupReady: boolean;
  desktop: boolean | undefined;
  cloud: boolean;
  backup: boolean;
  mode: SettingsMode;
  bots: number;
  routines: number;
  flux: boolean;
  unpaired: boolean;
  chromeOffer?: number;
  approval: boolean;
  call: boolean;
  working: boolean;
  error: boolean;
  offline: boolean;
  update: boolean;
  announcement: boolean;
}

export const START_QUIET = 10 * 60_000;
const firstWeek = ["fw-routine", "ph-get-app", "fw-today", "fw-backup", "fw-apps", "fw-needs", "fw-hire", "fw-library", "fw-about-me", "fw-notify"];

export function silent(f: HelperFacts, now: number) {
  return !f.setupReady || f.desktop === undefined || now < f.startedAt + START_QUIET || now < f.quietUntil
    || f.approval || f.call || f.working || f.error || f.offline || f.update || f.announcement;
}

export function eligible(h: Helper, f: HelperFacts, now = Date.now()) {
  if (h.platform === "desktop" && !f.desktop) return false;
  if (h.action.address) {
    const address = parseSettingsAddress(h.action.address);
    if (address?.scope !== "app" || !address.name) return false;
    const card = resolveSettingsCard(`${address.section}.${address.name}`);
    if (!card || (card.surface === "desktop" && !f.desktop) || cloudCardBlocked(card, f.cloud)
      || (f.mode === "simple" && isAdvancedOnlyCard(card.section, card.id))) return false;
  }
  switch (h.id) {
    case "fw-hire":
    case "fw-library": return f.bots < 3;
    case "fw-routine": return !f.routines;
    case "fw-backup": return f.backup;
    case "fw-apps": return f.flux;
    case "ph-get-app": return f.unpaired;
    case "br-add-chrome": return !!f.chromeOffer && now - f.chromeOffer < 120_000;
    default: return true;
  }
}

export function pickHelper(f: HelperFacts, r: HelperRecord, now: number): Helper | null {
  if (r.level === "off" || silent(f, now)) return null;
  const day = localDay(now);
  const week = r.shown.filter(s => s.day > day - 7);
  if (week.length >= 3 || week.some(s => s.day >= day)) return null;
  const available = helpers.filter(h => {
    if (r.closed.includes(h.id) || r.pressed.includes(h.id) || !eligible(h, f, now)) return false;
    const dates = r.shown.filter(s => s.id === h.id);
    if (h.id === "ph-get-app") {
      const age = day - r.firstDay;
      return age < 14 && !dates.some(s => (s.day - r.firstDay >= 7) === (age >= 7));
    }
    return dates.length < 3 && dates.every(s => day - s.day >= 4);
  });
  const chrome = available.find(h => h.id === "br-add-chrome");
  if (chrome) return chrome;
  const monthStart = new Date(now).getDate() <= 3 && available.find(h => h.moment === "month_start");
  if (monthStart) return monthStart;
  if (day - r.firstDay < 7) {
    for (const id of firstWeek) {
      const match = available.find(h => h.id === id);
      if (match) return match;
    }
  }
  if (day - r.firstDay >= 7 && day - r.firstDay < 14) {
    const phone = available.find(h => h.id === "ph-get-app");
    if (phone) return phone;
  }
  return available.find(h => !r.shown.some(s => s.id === h.id)) ?? available[0] ?? null;
}
