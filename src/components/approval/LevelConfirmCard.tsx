// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX-TRUST-MOMENTS-1012 3.3: the confirm card for a higher pick to Full access
// or No limits, on the desktop. It is the warning and the open-conversations
// preview in one place: in Settings › Level it stands where the example table
// was; from the chat chip it is the same card, without counts, in a dialog.
import { openLayers, useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { useLayoutEffect, useRef } from "react";
import { Button } from "../ui/Button";
import "../ui/look-more.css";
import { ignoreHeldKey, useGrantGuard, type GrantPress } from "./grant-press";
import { levelWords } from "./level-words";
import { t } from "@/lib/i18n";
import { chatLevelName, levelName } from "@/lib/fold-words";
import { confirmEffectLine, type LevelRoutine } from "@/lib/level-change";
import type { PermissionMode } from "@/lib/permission-mode";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";

export type LevelConfirmEffect =
  | { kind: "default"; conversations: number; routines: readonly LevelRoutine[] }
  | { kind: "conversation" }
  | { kind: "routine"; routine: string };

const confirmTitle = (target: "full" | "unlimited", bot: string) => target === "unlimited"
  ? levelWords().change.replace("{bot}", () => bot)
  : t("ux.l1.confirm.title", { level: levelName(target), bot });

export function LevelConfirmCard({ bot, target, keep, effect, onThisComputer, notice, error, busy, onKeep, onUse, onOnlyNew, boxed, press }: {
  press?: GrantPress;
  bot: string;
  target: "full" | "unlimited";
  /** the level the owner stays on: the preview's, never a remembered one */
  keep: PermissionMode;
  effect: LevelConfirmEffect;
  /** the bot drives this computer */
  onThisComputer: boolean;
  /** the stale line, on a card that came back from a fresh preview */
  notice?: string;
  /** a refused save: the card stays open with it */
  error?: string;
  busy?: boolean;
  onKeep: () => void;
  onUse: () => void;
  onOnlyNew?: () => void;
  /** in a dialog: the heading and the buttons stay in view while the words scroll */
  boxed?: boolean;
}) {
  const grant = useGrantGuard(press, boxed ? undefined : target);
  const inline = useRef<HTMLDivElement>(null);
  // Start at the warning even when it is taller than the pane. Keep is the first action.
  useLayoutEffect(() => {
    const card = inline.current;
    const top = openLayers()[0];
    if (!card || (top && !top.container?.contains(card))) return;
    grant.keep.current?.focus({ preventScroll: true });
    card.scrollIntoView({ block: "start", behavior: "instant" });
  }, [target, grant.keep]);
  const level = levelName(target);
  const heading = confirmTitle(target, bot);
  const stale = notice && <p role="status" data-level-stale className="text-warning">{notice}</p>;
  const title = <h3 className="lk-dialog-title text-ink">{heading}</h3>;
  // Split the reviewed translation before inserting a name, which can itself contain sentences.
  const [intro = "", ...warnings] = target === "unlimited"
    ? t("ux.l1.confirm.unlimitedBody", { level }).split(/(?<=\.)\s+|(?<=[。।])\s*/u)
    : [t("ux.l1.confirm.fullBody", { level }), t("ux.l1.confirm.fullStill")];
  const words = <>
      <p className="text-ink">{intro.replace("{bot}", () => bot)}</p>
      <ul className="list-disc space-y-1 pl-5">
        {warnings.map(line => <li key={line}>{line}</li>)}
        <li>{levelWords().payment}</li>
      </ul>
      {onThisComputer && <p>{t("ux.l1.confirm.onComputer")}</p>}
      <p data-level-effect>
        {effect.kind === "default" ? confirmEffectLine(effect.conversations, effect.routines)
          : effect.kind === "routine" ? t("ux.l1.confirm.everyRun", { routine: effect.routine })
          : t("ux.l1.confirm.thisConversation")}
      </p>
      {error && <p role="alert" className="text-warning">{error}</p>}
  </>;
  const actions = <>
      <div className={cn("mt-1 flex flex-wrap gap-2", !grant.move && "justify-end")}>
        <Button kind="quiet" type="button" ref={grant.keep} disabled={busy} data-layer-keep onClick={onKeep} className="min-h-11 focus:outline-2 focus:outline-offset-2 focus:outline-focus">{t("ux.l1.confirm.keep", { level: boxed ? chatLevelName(keep) : levelName(keep) })}</Button>
        <Button kind="primary" ref={grant.ref} disabled={busy || grant.disabled} {...grant.action(onUse)} className="min-h-11">{t("ux.l1.confirm.use", { level })}</Button>
      </div>
      {effect.kind === "default" && onOnlyNew && (
        <div>
          <button type="button" disabled={busy} {...grant.action(onOnlyNew)} className="inline-flex min-h-11 items-center rounded-md px-2 text-[12.5px] text-accent hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-70">
            {t("ux.l1.confirm.onlyNew")}
          </button>
          {effect.routines.length > 0 && <p className="px-2 text-[12px]">{t("ux.l1.confirm.routinesFollow")}</p>}
        </div>
      )}
  </>;
  const shape = "text-[13px] leading-5 text-ink-secondary [overflow-wrap:anywhere]";
  if (boxed) return (
    <div data-level-confirm={target} role="group" aria-label={heading} className={cn("flex min-h-0 flex-col", shape)}>
      <BoxHead className="block px-6 pt-6 pb-2">{title}</BoxHead>
      <BoxBody tabIndex={0} role="region" aria-label={heading} className="flex flex-col gap-2 px-6">{stale}{words}</BoxBody>
      <BoxFoot onKeyDown={ignoreHeldKey} className="block px-6 pb-6 pt-3">{actions}</BoxFoot>
    </div>
  );
  return (
    <div ref={inline} onKeyDown={ignoreHeldKey} tabIndex={0} data-level-confirm={target} role="group" aria-label={heading} className={cn("flex scroll-mt-2 flex-col gap-1.5 [&_button]:scroll-my-2", shape)}>
      {stale}
      {title}
      {words}
      {actions}
    </div>
  );
}

/** The chat chip's door to the card. */
export function LevelConfirmDialog({ onKeep, ...card }: Parameters<typeof LevelConfirmCard>[0]) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "level-confirm", kind: "dialog", initialFocus: "[data-layer-keep]", onEscape: onKeep });
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-6" onMouseDown={(event) => event.target === event.currentTarget && onKeep()}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={confirmTitle(card.target, card.bot)} className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-3rem)] lk-dialog w-full max-w-[480px]")}>
        <LevelConfirmCard {...card} onKeep={onKeep} boxed />
      </div>
    </div></LayerSurface>;
}
