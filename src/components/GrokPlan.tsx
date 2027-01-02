// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Grok plan signs in through Grok's own program, like Claude Code and Codex. Whoever still has the earlier sign-in sees one calm card: one
// press signs in there, and the bots move over by themselves (server/grok-plan-move.ts). The card names the account the press is for: signed in
// to any other one, it asks again with that name. Lazy on every surface, so none of it is in the first paint.
import { useCallback, useEffect, useRef, useState } from "react";

import { localeCode, t } from "@/lib/i18n";
import { currentLocalEngineLogin } from "@/lib/engine-signin-surface";
import { api, useStore, type InstanceInfo } from "@/state/store";
import type { GrokPlanMoveReading } from "../../shared/setup";
import { EngineManagement } from "./EngineManagement";
import { EngineSetup, needsCli } from "./EngineSetup";
import { EngineSignInButton, primary, secondaryButton } from "./EngineSignInButton";
import { botSettingsWord } from "./settings/bot-settings-words";

const MOVE = "/api/grok-plan/move";
const refreshConnections = () => window.dispatchEvent(new Event("murage:provider-connections-changed"));
const signedIn = (instance: InstanceInfo) => instance.snapshot.state === "available" && instance.snapshot.authenticated === true && !instance.snapshot.authUnverified;
/** Only the press is left: signed in with Grok's own program to an account the card can name, on the owner's computer. */
const ready = (instance: InstanceInfo, move: GrokPlanMoveReading) => signedIn(instance) && Boolean(move.account) && Boolean(currentLocalEngineLogin());
const readMove = (): Promise<GrokPlanMoveReading | null> => api(MOVE).then((answer: { grokMove: GrokPlanMoveReading | null }) => answer.grokMove);
export const grokProgram = (instances: readonly InstanceInfo[], id?: string): InstanceInfo | undefined =>
  instances.find(each => each.instanceId === id) ?? instances.find(each => each.driverKind === "grokAgent" && each.enabled !== false);

/** One press: sign in with Grok's own program, or move what the card names to the account it names. */
function GrokPlanButton({ instance, move, noBots = false, startOpen, onDone, pending: [busy, setBusy] }: { instance: InstanceInfo; move?: GrokPlanMoveReading | null; /** No bot uses the earlier sign-in: the press only removes it. */ noBots?: boolean; /** Opens the sign-in by itself, once for each new number. */ startOpen: number; onDone: () => void; pending: [boolean, (busy: boolean) => void] }) {
  const { refreshInstances } = useStore();
  const [failed, setFailed] = useState(false);
  const send = async (account: string) => {
    setBusy(true); setFailed(false);
    try { await api(MOVE, { method: "POST", body: JSON.stringify({ instanceId: instance.instanceId, account }) }); }
    catch { setFailed(true); }
    setBusy(false);
    refreshConnections(); onDone();
  };
  const signedInNow = async () => {
    void refreshInstances().catch(() => {});
    const now = move && await readMove().catch(() => null);
    // The card named the earlier sign-in's own account. Another account is named first.
    if (now?.account?.same && !now.pressed && !now.update) await send(now.account.id);
    else onDone();
  };
  return <>
    {move && ready(instance, move) ? <button type="button" data-grok-plan-move className={primary} disabled={busy} onClick={() => void send(move.account!.id)}>{t(noBots ? "grokPlan.useNoBots" : "grokPlan.use")}</button>
      : !move && signedIn(instance) ? null
      : <EngineSignInButton key={startOpen} instanceId={instance.instanceId} name={instance.displayName} command={instance.install?.signInCommand} label={t("modelSignIn.grok.button")} startOpen={startOpen > 0} onDone={() => void signedInNow()} />}
    {failed && <p role="alert" className="mt-2 text-[12px] text-danger">{t(noBots ? "modelSignIn.signOutFailed" : "grokPlan.failed")}</p>}
  </>;
}

/** `move`: the earlier sign-in, when this computer still has one. */
export function GrokPlanCard({ move, startOpen = 0, onDone, onRemove, onLater }: { move?: GrokPlanMoveReading | null; startOpen?: number; onDone: () => void; /** Needs you: the owner said "Not now". */ onLater?: () => void; /** Signs out of the earlier sign-in. */ onRemove?: () => void }) {
  const { state, dispatch } = useStore();
  const pending = useState(false), [busy, setBusy] = pending;
  const [installed, setInstalled] = useState(0), [laterFailed, setLaterFailed] = useState(false);
  const instance = grokProgram(state.instances, move?.instanceId);
  const names = (users: GrokPlanMoveReading["users"]) => new Intl.ListFormat(localeCode(), { type: "conjunction" }).format(users.map(user => user.learning ? t("grokPlan.learning") : user.name));
  const users = move?.users ?? [], other = users.filter(user => user.otherModel), waiting = users.filter(user => !user.otherModel);
  const line = "text-[12.5px] leading-relaxed text-ink-secondary";
  const canMove = Boolean(move && instance && ready(instance, move) && !move.update);
  const defaultAccount = move?.defaultUsesEarlier && currentLocalEngineLogin() && <button type="button" className={secondaryButton} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "whoPays", anchor: "new-bot-payer-heading" })}>{botSettingsWord("newPayer")}</button>;
  // the update is done: what the card says is read again
  const version = instance?.snapshot.version, asked = useRef(version), again = useRef(onDone);
  again.current = onDone;
  useEffect(() => { if (asked.current !== version && move?.update) again.current(); asked.current = version; }, [version, move?.update]);
  const choose = (user: GrokPlanMoveReading["users"][number]) => {
    if (!user.threadId) { dispatch({ type: "toggleSettings", open: true, botId: user.id, intent: { section: "model" } }); return; }
    dispatch({ type: "toggleAppSettings", open: false });
    dispatch({ type: "select", id: user.id, threadId: user.threadId });
  };
  if (move && !users.length && (!move.pressed || move.defaultUsesEarlier)) return <div data-grok-plan className="space-y-2">
    <p className="text-[13px] text-ink">{t("grokPlan.bodyNoBots")}</p>
    {move.defaultUsesEarlier ? defaultAccount
      : instance && canMove ? <GrokPlanButton instance={instance} move={move} noBots startOpen={0} onDone={onDone} pending={pending} />
      : onRemove && <button type="button" className={primary} onClick={onRemove}>{t("grokPlan.useNoBots")}</button>}
  </div>;
  const later = () => {
    setBusy(true);
    return api(MOVE, { method: "POST", body: JSON.stringify({ later: true }) }).then(onLater, () => setLaterFailed(true)).finally(() => setBusy(false));
  };
  const why = <p className={line}>{t("grokPlan.why")}</p>;
  return <div data-grok-plan className="space-y-2">
    {move && !move.pressed && (canMove || move.update ? <>
      <p className="text-[13px] font-medium text-ink">{t("grokPlan.readyTitle")}</p>
      {why}
      {move.update ? <p className={line}>{t("grokPlan.update", { bots: names(users) })}</p>
        : waiting.length > 0 && <p className={line}>{move.defaultUsesEarlier ? names(waiting) : t("grokPlan.readyBody", { bots: names(waiting) })}</p>}
    </> : <>
      <p className="text-[13px] font-medium text-ink">{t("grokPlan.title")}</p>
      {why}
      <p className={line}>{move.defaultUsesEarlier ? names(users) : t("grokPlan.body", { bots: names(users) })}</p>
    </>)}
    {move && !move.pressed && !move.update && (canMove ? waiting.length > 0 : Boolean(move.earlier)) && <p data-grok-plan-account className={`${line} break-words`}>
      {canMove && !move.account!.same && move.earlier && move.earlier !== move.account!.name ? t("grokPlan.accountOther", { account: move.account!.name, earlier: move.earlier })
        : t("grokPlan.account", { account: canMove ? move.account!.name : move.earlier! })}</p>}
    {move && !move.pressed && !move.update && !move.earlier && (!canMove || waiting.length > 0) && <p data-grok-plan-unknown className={line}>{t("grokPlan.accountUnknown", { button: t("grokPlan.use") })}</p>}
    {move?.pressed && waiting.length > 0 && <p role="status" className={line}>{t("grokPlan.moving", { bots: names(waiting) })}</p>}
    {other.length > 0 && <>
      <p className={line}>{t("grokPlan.otherModel", { bots: names(other) })}</p>
      {(move?.pressed || canMove && !waiting.length) && <div className="flex flex-wrap gap-2">{other.map(user => <button key={user.id} type="button" className={secondaryButton}
        onClick={() => choose(user)}>{t("grokPlan.choose", { bot: user.name })}</button>)}</div>}
    </>}
    {move?.defaultUsesEarlier && <><p className={line}>{t("grokPlan.bodyNoBots")}</p>{defaultAccount}</>}
    {!instance ? <button type="button" className={secondaryButton} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })}>{t("modelSignIn.grok.button")}</button>
      : needsCli(instance) ? <EngineSetup instance={instance} onInstalled={() => setInstalled(1)} />
        : move?.update && currentLocalEngineLogin() ? <EngineManagement instance={instance} />
        : move?.pressed || canMove && !waiting.length ? null
          : signedIn(instance) && !move ? <p role="status" className={line}>{t("engineChatLink.signedIn", { name: instance.displayName })}</p>
            : <GrokPlanButton instance={instance} move={move} startOpen={startOpen || installed} onDone={onDone} pending={pending} />}
    {onLater && move?.later === false && currentLocalEngineLogin() && <button type="button" className="min-h-8 rounded-md px-3 text-[12.5px] text-ink-secondary hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50" disabled={busy} onClick={() => void later()}>{t("grokPlan.later")}</button>}
    {laterFailed && <p role="alert" className="text-[12px] text-danger">{t("notifyMe.errorSave")}</p>}
  </div>;
}

/** The card where nothing else has read the move yet (Settings, the first start). */
export default function GrokPlan({ startOpen, onSignedIn, onGone, onRemove }: { startOpen?: number; /** The sign-in window closed. */ onSignedIn?: () => void; onGone?: () => void; onRemove?: () => void | Promise<void> }) {
  const [move, setMove] = useState<GrokPlanMoveReading | null>();
  const mounted = useRef(true), last = useRef(move), gone = useRef(onGone);
  gone.current = onGone;
  const read = useCallback(async () => {
    const next = await readMove().catch(() => last.current ?? null);
    if (!mounted.current) return;
    if (last.current && !next) gone.current?.();
    last.current = next; setMove(next);
  }, []);
  useEffect(() => { mounted.current = true; void read(); return () => { mounted.current = false; }; }, [read]);
  const [removing, setRemoving] = useState(false);
  const pressed = move?.pressed === true || removing && Boolean(move);
  useEffect(() => {
    if (!pressed) return;
    const timer = setInterval(() => void read(), 5000);
    return () => clearInterval(timer);
  }, [pressed, read]);
  return move === undefined ? null : <GrokPlanCard move={move} startOpen={startOpen} onDone={() => { onSignedIn?.(); void read(); }} onRemove={onRemove && (() => void Promise.resolve(onRemove()).then(() => { setRemoving(true); return read(); }))} />;
}
