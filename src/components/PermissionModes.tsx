// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Hand, ShieldCheck, ShieldOff, Zap } from "lucide-react";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { PermissionMode } from "@/lib/permission-mode";
import { chatLevelName, levelName } from "@/lib/fold-words";

/** The four levels, named exactly Ask, Auto, Full access, No limits (the
 * frozen names). `detail` is read from the catalogue when it is used, not
 * when this module loads, so it follows the locale in force. */
const level = (mode: PermissionMode, detailKey: LocaleKey) => ({
  mode, label: levelName(mode), chip: chatLevelName(mode),
  get detail() { return t(detailKey); },
});
export const PERMISSION_MODES: ReadonlyArray<{ mode: PermissionMode; label: string; chip: string; readonly detail: string }> = [
  level("ask", "ux.l1.level.askDetail"),
  // UX-TRUST-MOMENTS-1012 section 8 rows 16, 17: a send to someone it knows goes ahead at Auto
  level("auto", "ux.l1.level.autoDetail"),
  level("full", "ux.l1.level.fullDetail"),
  level("unlimited", "ux.l1.level.unlimitedDetail"),
];

/** Engines whose headless mode cannot ask. Lower levels use file edits only;
 * No limits runs commands and checks the native requests Murage receives. */
const ENGINES_THAT_CANNOT_ASK = new Set(["antigravityAgent"]);
export const engineCannotAsk = (driverKind: string | undefined): boolean => Boolean(driverKind && ENGINES_THAT_CANNOT_ASK.has(driverKind));

export const PermissionModeIcon = ({ mode, size, className }: { mode: PermissionMode; size: number; className: string }) =>
  mode === "unlimited" ? <Zap size={size} className={className} /> : mode === "full" ? <ShieldOff size={size} className={className} /> : mode === "auto" ? <ShieldCheck size={size} className={className} /> : <Hand size={size} className={className} />;
