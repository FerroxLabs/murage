// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The phone's level sheet (UX L7 part 2; plan L7): the composer's level chip
// opens this over the chat below `md`. Ask and Auto can be picked here; Full
// access and No limits are listed greyed, because they are set on the
// computer, where the owner can see what they change (server/full-access.ts
// refuses them from a phone anyway). Loaded on first open, so it stays off the
// first paint.
import { PermissionModeMenu } from "../PermissionModeMenu";
import type { PermissionMode } from "@/lib/permission-mode";

/** The only levels a phone sets. */
export const PHONE_LEVELS: ReadonlySet<PermissionMode> = new Set(["ask", "auto"]);

/** The pick a phone may make: Ask or Auto, never Full access or No limits. */
export function phoneLevelPick(mode: PermissionMode): "ask" | "auto" | null {
  return mode === "ask" || mode === "auto" ? mode : null;
}

export interface PhoneLevelSheetProps {
  botName: string;
  botDefault?: PermissionMode;
  current: PermissionMode;
  /** a routine's own conversation: the level is the routine's */
  routine?: string;
  /** the engine's name when it cannot ask before acting (PermissionModeMenu's engineCannotAsk) */
  engineCannotAsk?: string;
  /** the engine's name when it runs on its own tools and approvals */
  engineOwnApprovals?: string;
  onPick: (mode: "ask" | "auto") => void;
  onClose: () => void;
}

export function PhoneLevelSheet({ routine, onPick, ...props }: PhoneLevelSheetProps) {
  return <PermissionModeMenu {...props} phone desktop={false} scope={{ routine }} onPick={(mode) => {
    const pick = phoneLevelPick(mode);
    if (pick) onPick(pick);
  }} />;
}
