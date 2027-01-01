// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { api, fromAnswer, roomAnswer, type Action, type AppState, type Bot, type ConfigStatus, type Group, type InstanceInfo, type ModelSelection } from "@/state/store";
import { configReply, instancesReply, routinesReply, sidebarReply } from "@/state/hydrate-bodies";
import { THROUGH_ACCOUNT, accountOf, isPlainChatGpt, nameConnections, payerOf, selectionInUse } from "@/lib/provider-model-picker";
import { t } from "@/lib/i18n";
import type { Routine, RoutineSchedule } from "@/lib/routines";
import { sw } from "@/lib/settings-words";
import { serviceIdentity } from "../../shared/provider-service";
import { payerMark, payingBotIds } from "../../shared/routine-shown";

const through = (name = "") => sw("picker.about.through", { name: name || sw("picker.missing") });

/** What a selection runs on and who pays, in the picker's words. Where Murage can't tell who pays, it says so. Undefined
 *  while the accounts have not been read yet. */
function payerWords({ instances, config }: Pick<AppState, "instances" | "config">, bot: Bot, chosen: ModelSelection): string | undefined {
  if (!config || !instances.length) return;
  const connections = nameConnections([], config.modelConnections);
  const selection = selectionInUse(chosen, connections);
  const engine = instances.find(row => row.instanceId === selection.instanceId);
  const payer = payerOf(selection, instances, connections);
  const runsOn = (connection: string) => t("settings.l6.usage.runsOn", { connection });
  const unsure = (name = "") => through(name || engine?.displayName);
  if (payer === "flux") return runsOn(t("modelPicker.fluxCredit"));
  if (payer === "local") return sw("picker.about.local");
  if (payer === "cloud") return unsure("ollama.com");
  if (payer === "through") return unsure(accountOf(selection, engine, connections).slice(THROUGH_ACCOUNT.length));
  if (selection.connectionId) {
    const name = connections.find(row => row.id === selection.connectionId)?.label;
    return name && payer !== "unknown" ? runsOn(t(`modelPicker.chip.${payer}`, { name })) : unsure(name);
  }
  const model = engine?.models.options.find(row => row.id === selection.model);
  if (payer === "provider") {
    // An engine can hold several providers. One it names is billed there when Murage knows that service.
    const service = model?.provider ? serviceIdentity({ connection: { preset: model.provider } } as Parameters<typeof serviceIdentity>[0]) : undefined;
    return service ? runsOn(t("modelPicker.chip.key", { name: service.name })) : unsure(model?.provider ?? /^(.+?)::/.exec(selection.model)?.[1]);
  }
  // A model the engine does not list may be another provider's, and a folder can hold a Claude sign-in of its own.
  const own = model && !(engine?.driverKind === "claudeAgent" && bot.cwd);
  const name = isPlainChatGpt(engine, payer) ? "ChatGPT" : engine?.displayName ?? "";
  return own && payer !== "unknown" ? runsOn(t(`modelPicker.chip.${payer}`, { name })) : unsure(name);
}

/** Who pays for a bot's routine. A routine runs on the bot's own AI, never on the one picked for a single chat
 *  (server/turn-selection.ts), and on its backup at a limit if the owner allowed that for routines. The offer says it
 *  before the press. A routine that is already there runs on what it is set to now, whichever bot shows the card. In a
 *  room every member uses its own AI, and a cloud run uses that computer's. Needs usePayerWords. */
export function routinePayer(state: Pick<AppState, "bots" | "groups" | "instances" | "config">, botId: string, routine?: Routine): string | undefined {
  if (routine?.target === "room-goal") return through(state.groups.find(row => row.id === routine.groupId)?.name);
  if (routine?.runOn === "cloud") return through(state.instances.find(row => row.driverKind === "boxAgent")?.displayName);
  const bot = state.bots?.find(row => row.id === (routine?.botId ?? botId));
  const payer = bot && payerWords(state, bot, bot.modelSelection);
  const backup = payer && bot.limitBackup?.routines ? payerWords(state, bot, bot.limitBackup.selection) : undefined;
  return backup ? `${payer} ${t("slik.backupTitle")}: ${backup}` : payer;
}

/** What a card shows of a routine, for the press that switches it on: the server holds the press to it (server/index.ts
 *  routineAsShown). */
export interface ShownRoutine { payer: string; schedule: RoutineSchedule }

/** The press that starts scheduled runs. It sends what its card showed, and the server switches on only that. Undefined: something
 *  changed, nothing was switched on, and the window has read the routine, its bot and who pays again, so the card shows them. */
export async function pressAsShown<T>(state: Parameters<typeof routinePayer>[0], dispatch: (action: Action) => void, botId: string, routine: Routine | undefined, press: (payer: string) => Promise<T>): Promise<T | undefined> {
  try {
    return await press(payerMark(state, botId, state.instances, state.config?.modelConnections ?? [], routine));
  } catch (cause) {
    try { await readAgain(dispatch, botId, routine?.id); } catch { /* the card says that the press failed, and the next press reads again */ }
    if ((cause as { body?: { code?: unknown } } | null)?.body?.code === "routine_changed") return;
    throw cause;
  }
}

async function readAgain(dispatch: (action: Action) => void, botId: string, routineId?: string): Promise<void> {
  let routine: Routine | undefined;
  if (routineId) {
    routine = routinesReply<Routine, unknown>(await api("/api/routines")).routines.find(row => row.id === routineId);
    if (!routine) return dispatch({ type: "routineDeleted", routineId });
    dispatch({ type: "routinePatched", routine });
  }
  // A room has its own members and folder, and there is no read of one room alone.
  const groups = routine?.target === "room-goal" ? (sidebarReply(await api("/api/bots?view=sidebar")).groups ?? []) as Group[] : [];
  const room = groups.find(row => row.id === routine?.groupId);
  if (room) dispatch(roomAnswer(room));
  await Promise.all([
    ...payingBotIds({ bots: [], groups }, botId, routine).map(id =>
      api(`/api/bots/${id}`).then(({ bot }) => dispatch({ type: "botPatched", ...fromAnswer(bot), bot }))),
    api("/api/config").then(body => dispatch({ type: "configStatus", config: configReply<ConfigStatus>(body) })),
    api("/api/instances").then(body => { const { instances, listed } = instancesReply<InstanceInfo>(body); dispatch({ type: "instances", instances, listed }); }),
  ]);
}

/** True once the words a payer is named in are here: they are in the lazy Settings pack. */
export function usePayerWords(): boolean {
  const [words, setWords] = useState(false);
  useEffect(() => {
    let live = true;
    void import("@/lib/settings-copy").then(() => { if (live) setWords(true); });
    return () => { live = false; };
  }, []);
  return words;
}

export function RoutinePayer({ words }: { words?: string }) {
  return <p data-routine-payer className="text-sm text-ink-secondary">{words ?? t("jobConnect.check")}</p>;
}
