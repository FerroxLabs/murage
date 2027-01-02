// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { initialState, reducer, type Action } from "../state/store";
import { parseSettingsAddress } from "./settings-address";
import { openHelper } from "./helper-actions";
import { pickHelper, type HelperFacts } from "./helpers";
import { localDay, type HelperRecord } from "./helpers-record";
import { setLocale, t } from "./i18n";
import { localeChoices, localeLoaders, type LocaleKey } from "../locales";
import helpers from "../data/helpers.json";
import { expect, it } from "vitest";
import { resolveSettingsCard, cardLabel } from "./settings-card-registry";
import { isSimpleCard } from "./settings-simple-cards";
import { searchSettingsCards } from "./settings-search";

it("finds the Tips switch in Simple by its name and synonyms", () => {
  const card = resolveSettingsCard("general.tips");
  expect(card?.anchor).toBe("tips-heading");
  expect(cardLabel(card!)).toBe("Tips");
  expect(isSimpleCard(card!.id)).toBe(true);
  for (const word of ["tips", "hints", "suggestions", "helpers"]) {
    expect(searchSettingsCards(word, true).some(hit => hit.card.id === card!.id), word).toBe(true);
  }
});

const noon = (offset: number) => new Date(2026, 2, 7 + offset, 12).getTime();
const now = noon(0);
const firstDay = localDay(now);
const record = (): HelperRecord => ({ level: "on", firstDay, shown: [], closed: [], pressed: [] });
const facts: HelperFacts = {
  startedAt: now - 600_000, quietUntil: 0, setupReady: true, desktop: true, cloud: false, backup: true, mode: "simple",
  bots: 2, routines: 0, flux: true, unpaired: true,
  approval: false, call: false, working: false, error: false, offline: false, update: false, announcement: false,
};

it("shows one per local day and three in any seven days over 21 days", () => {
  const r = record();
  for (let i = 0; i < 21; i++) {
    const time = noon(i);
    const day = localDay(time);
    expect(day).toBe(firstDay + i);
    const card = pickHelper(facts, r, time);
    if (i % 7 >= 3) {
      expect(card).toBeNull();
      continue;
    }
    expect(card).not.toBeNull();
    r.shown.push({ day, id: card!.id });
    expect(pickHelper(facts, r, time + 1)).toBeNull();
  }
});

it("spaces an ignored tip four calendar days apart and stops after its third day", () => {
  const r = only("fw-routine");
  const days = [];
  for (let i = 0; i < 21; i++) {
    const h = pickHelper(facts, r, noon(i));
    if (h) {
      r.shown.push({ id: h.id, day: firstDay + i });
      days.push(i);
    }
  }
  expect(days).toEqual([0, 4, 8]);
});

it("waits ten minutes, for setup, for the quiet period and for On", () => {
  const r = record();
  expect(pickHelper(facts, r, now - 1)).toBeNull();
  expect(pickHelper(facts, r, now)?.id).toBe("fw-routine");
  expect(pickHelper({ ...facts, setupReady: false }, r, now)).toBeNull();
  expect(pickHelper({ ...facts, quietUntil: now + 1 }, r, now)).toBeNull();
  expect(pickHelper(facts, { ...r, level: "off" }, now)).toBeNull();
});

it.each(["approval", "call", "working", "error", "offline", "update", "announcement"] as const)("silences for %s", reason => {
  expect(pickHelper({ ...facts, [reason]: true }, record(), now)).toBeNull();
});

function only(id: string): HelperRecord {
  return { ...record(), closed: helpers.map(h => h.id).filter(other => other !== id) };
}

it.each(["closed", "pressed"] as const)("never returns %s tips, even on a later launch", kind => {
  const r = { ...record(), [kind]: helpers.map(h => h.id) };
  expect(pickHelper(facts, r, noon(365))).toBeNull();
});

it.each([
  ["fw-routine", { routines: 1 }], ["fw-hire", { bots: 3 }], ["fw-library", { bots: 3 }],
  ["fw-apps", { flux: false }], ["ph-get-app", { unpaired: false }], ["ph-get-app", { cloud: true }],
  ["fw-backup", { cloud: true }], ["fw-notify", { desktop: false }], ["fw-about-me", { desktop: false }],
  ["fw-apps", { desktop: false }], ["fw-library", { desktop: false }], ["fw-backup", { desktop: false }],
  ["ph-get-app", { desktop: false }],
] as const)("withholds %s with %j", (id, changed) => {
  expect(pickHelper(facts, only(id), now)?.id).toBe(id);
  expect(pickHelper({ ...facts, ...changed }, only(id), now)).toBeNull();
});

it("offers the phone app in the first two weeks, once in each, and stops after pairing or closing", () => {
  const r = only("ph-get-app");
  expect(pickHelper(facts, r, now)?.id).toBe("ph-get-app");
  r.shown.push({ day: firstDay, id: "ph-get-app" });
  expect(pickHelper(facts, r, noon(6))).toBeNull();
  expect(pickHelper(facts, r, noon(7))?.id).toBe("ph-get-app");
  expect(pickHelper({ ...facts, unpaired: false }, r, noon(7))).toBeNull();
  expect(pickHelper(facts, { ...r, closed: [...r.closed, "ph-get-app"] }, noon(7))).toBeNull();
  expect(pickHelper(facts, r, noon(14))).toBeNull();
  r.shown.push({ day: firstDay + 7, id: "ph-get-app" });
  expect(pickHelper(facts, r, noon(12))).toBeNull();
});

it("offers Chrome just after browsing and never while working or after the signal expires", () => {
  const r = only("br-add-chrome");
  expect(pickHelper(facts, r, now)).toBeNull();
  const browsed = { ...facts, chromeOffer: now - 1 };
  expect(pickHelper(browsed, r, now)?.id).toBe("br-add-chrome");
  expect(pickHelper({ ...browsed, working: true }, r, now)).toBeNull();
  expect(pickHelper(browsed, r, now + 120_000)).toBeNull();
});

it("uses the record's first week, then rotates and favours Usage at month start", () => {
  const r = record();
  expect(pickHelper(facts, r, now)?.id).toBe("fw-routine");
  r.shown.push({ day: firstDay, id: "fw-routine" });
  expect(pickHelper(facts, r, noon(8))?.id).not.toBe("fw-routine");
  expect(pickHelper(facts, r, new Date(2026, 3, 1, 12).getTime())?.id).toBe("cm-usage");
});

it.each(helpers)("opens $id through its real address or store action", h => {
  const actions: Action[] = [];
  expect(openHelper(h, action => actions.push(action))).toBe(true);
  expect(actions).toHaveLength(1);
  const state = reducer(initialState, actions[0]!);
  if (h.action.address) {
    const parsed = parseSettingsAddress(h.action.address);
    expect(parsed?.scope).toBe("app");
    const id = parsed!.section + "." + parsed!.name;
    const card = resolveSettingsCard(id);
    expect(card).toBeDefined();
    expect(isSimpleCard(id)).toBe(true);
    expect(state).toMatchObject({ appSettingsOpen: true, appSettingsSection: card!.section, appSettingsAnchor: card!.anchor });
  } else if (h.id === "fw-library") {
    expect(state.teamLibrary).toMatchObject({ open: true, view: "bots" });
  } else {
    expect(state.activeView).toBe(h.id === "fw-needs" ? "needs-you" : h.id === "fw-routine" ? "routines" : "today");
  }
});

it.each([...localeChoices.map(({ code }) => code), "fr-partial"])("renders Settings and helper cards with normal fallback for %s", async code => {
  try {
    if (code === "fr-partial") localeLoaders[code] = async () => ({ "ux.helpers.tips": "Conseils" });
    expect(await setLocale(code)).toBe(code);
    const label = cardLabel(resolveSettingsCard("general.tips")!);
    if (code === "es") expect(label).toBe("Consejos");
    if (code === "fr-partial") expect(label).toBe("Conseils");
    if (code !== "en") expect(label).not.toBe("Tips");
    for (const h of helpers) for (const field of ["title", "line", "button"] as const) {
      const shown = t(`ux.helpers.${h.id}.${field}` as LocaleKey);
      if (code === "en" || code === "fr-partial") expect(shown).toBe(h[field]);
      else if (code === "de") expect(shown).toBe(h.de[field]);
      else expect(shown).not.toBe(h[field]);
    }
  } finally {
    if (code === "fr-partial") delete localeLoaders[code];
    await setLocale("en");
  }
});
