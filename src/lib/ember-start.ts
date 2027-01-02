// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { api } from "@/state/store";
import { routinesReply } from "@/state/hydrate-bodies";
import type { Routine, RoutineInput } from "./routines";
import { languageCode, t } from "./i18n";
import { en, type LocaleKey } from "@/locales";
import english from "@/locales/en-start/ember-start.json";
import { kinds, type Kind, type Point } from "./ember-starters";

Object.assign(en, english);
type Label = keyof typeof english extends `emberStart.${infer K}` ? K : never;
export function word(key: Label, params?: Record<string, string | number>) {
  return t(`emberStart.${key}` as LocaleKey, params);
}

export function readKind(subject: string) {
  try {
    const id = subject && localStorage.getItem("murage-start-kind:" + subject);
    return kinds.find(kind => kind.id === id);
  } catch { return undefined; }
}

export function saveKind(subject: string, id: Kind["id"] | "") {
  if (!subject) return;
  const key = "murage-start-kind:" + subject;
  if (id) localStorage.setItem(key, id);
  else localStorage.removeItem(key);
}

export function starterRequest(kind: Kind, point: Point) {
  const rule = point.id === "k1p1"
    ? "First ask once for the list. When it arrives, use only that list."
    : "Give the finished result now. Ask no questions first. Leave unknown facts blank. Invent nothing.";
  const ask = point.id === "k10p3" && !["en", "de"].includes(languageCode()) ? point.ask.split(":")[0] + ": " + word(point.id) : point.ask;
  return [word(kind.id), word(point.id), "", ask, rule,
    "Reply in " + languageCode() + ". Draft only. Do not send or change anything."].join("\n");
}

export function starterSchedule(point: Point) {
  return { type:"daily" as const, time:"08:00", weekdays:point.repeat === "weekly" ? [1] : [1,2,3,4,5] };
}

// A second press (including another window or a lost response) must find the first schedule.
export async function repeatStarter(botId: string, kind: Kind, point: Point, payer: string): Promise<Routine | undefined> {
  if (!point.repeat) return;
  const input: RoutineInput = {
    botId, name: word(point.id), prompt: starterRequest(kind, point), runOn: "ember", enabled: true,
    schedule: starterSchedule(point),
  };
  return navigator.locks.request("murage-repeat:" + botId, async () => {
    const { routines } = routinesReply<Routine, unknown>(await api("/api/routines"));
    const existing = routines.find(row => row.botId === botId && row.prompt === input.prompt);
    if (existing) return existing;
    const { routine } = await api("/api/routines", { method:"POST", body:JSON.stringify({ ...input, shown: { payer, schedule: input.schedule } }) });
    return routine;
  });
}

export async function changeStarterRoutine(id: string, patch: { enabled: false } | { enabled: true; shown: { payer: string; schedule: Routine["schedule"] } } | { schedule: Extract<Routine["schedule"], {type:"daily"}> }): Promise<Routine> {
  const { routine } = await api("/api/routines/" + encodeURIComponent(id), { method:"PATCH", body:JSON.stringify(patch) });
  return routine;
}
