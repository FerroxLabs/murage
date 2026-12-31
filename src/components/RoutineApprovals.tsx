// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The routine editor's approval settings: the level this routine's runs are
// capped at, subject to the bot's current level, and the
// approvals "Always allow for this routine" remembered, each removable. The
// server decides what each covers (server/routine-permissions.ts); this only
// shows it. Writing either is the desktop app's alone, like every routine edit.
import { localeCode } from "@/lib/i18n";
import { useState } from "react";
import { api, useStore } from "@/state/store";
import { describeGrant } from "@/lib/remembered-grants";
import { grantKeyWords } from "@/lib/routine-grant-words";
import { PERMISSION_MODES } from "./PermissionModes";
import type { PermissionMode } from "@/lib/permission-mode";
import type { Routine } from "@/lib/routines";

export type RoutineLevelChoice = PermissionMode | "inherit";

export function routineLevelChoice(routine?: Pick<Routine,"permissionMode"|"permissionExplicit">): RoutineLevelChoice {
 return routine?.permissionExplicit === false ? "inherit" : routine?.permissionMode ?? "inherit";
}

export function routinePermissionPatch(choice:RoutineLevelChoice,routine?:Pick<Routine,"permissionMode"|"permissionExplicit">): {permissionMode?:RoutineLevelChoice} {
 return routine && choice === routineLevelChoice(routine) ? {} : {permissionMode:choice};
}

export function routineLevelHelp(choice: RoutineLevelChoice): string {
  if (choice === "inherit") {
    switch (localeCode()) {
      case "de": return "Es gilt die niedrigere Stufe der beiden, die gerade für den Bot gilt und die für diese Routine gespeichert ist. Hat der Bot keine Grenzen, gilt das auch für die Routine.";
      case "es": return "Usa el nivel más bajo entre el actual del bot y el guardado con la rutina. Si el bot está en Sin límites, la rutina también.";
      case "fr": return "Le niveau le plus bas entre celui du bot et celui enregistré pour la routine s’applique. Si le bot passe à Sans limites, la routine aussi.";
      case "hi": return "बॉट के मौजूदा स्तर और रूटीन के साथ सहेजे गए स्तर में से निचला स्तर लागू होता है। बॉट बिना सीमा पर हो तो रूटीन भी उसी स्तर पर चलता है।";
      case "ja": return "ボットの現在のレベルとルーチンに保存したレベルのうち、低い方を使います。ボットが「制限なし」の場合はルーチンも「制限なし」です。";
      case "pt-BR": return "Usa o menor nível entre o atual do bot e o salvo na rotina. Se o bot estiver em Sem limites, a rotina também estará.";
      case "zh": return "使用机器人当前级别和例程保存的级别中较低的一个。如果机器人设为“无限制”，例程也会跟随。";
      default: return "Uses the lower of the bot’s current level and the level saved with this routine. If the bot has No limits, the routine follows it.";
    }
  }
  const detail = PERMISSION_MODES.find((entry) => entry.mode === choice)!.detail;
  return `Every run of this routine: ${detail.charAt(0).toLowerCase()}${detail.slice(1).replace(/\.$/, "")}.`;
}

export function RoutineApprovalLevel({
  value,
  onChange,
  botMode,
}: {
  value: RoutineLevelChoice;
  onChange: (value: RoutineLevelChoice) => void;
  botName: string;
  botMode: PermissionMode;
}) {
  return (
    <div>
      <label className="flex flex-wrap items-center gap-2 text-[12px] text-ink">
        <span>Approvals for this routine</span>
        <select
          aria-label="Approvals for this routine"
          value={value}
          onChange={(event) => onChange(event.target.value as RoutineLevelChoice)}
          className="rounded-lg border border-hairline/50 bg-panel px-3 py-2 text-[12px] text-ink outline-none focus:border-accent"
        >
          <option value="inherit">Follow bot</option>
          {PERMISSION_MODES.map((entry) => <option key={entry.mode} value={entry.mode}>{entry.label}</option>)}
        </select>
      </label>
      <div className="mt-1.5 text-[10.5px] leading-relaxed text-ink-secondary">{routineLevelHelp(value)} {value === "unlimited" || value === "inherit" && botMode === "unlimited" ? "Only wipes and catastrophes ask." : value === "inherit" ? "" : "Reading your keys always asks."}</div>
    </div>
  );
}

export function RoutineGrants({ routine }: { routine: Pick<Routine, "id" | "alwaysAllow" | "scriptApprovedAt"> }) {
  const { state, dispatch } = useStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keys = routine.alwaysAllow ?? [];

  const remove = async (key: string) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      const response = await api(`/api/routines/${encodeURIComponent(routine.id)}/always-allow/remove`, { method: "POST", body: JSON.stringify({ key }) });
      if (response?.routine) dispatch({ type: "routinePatched", routine: response.routine });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove it. Try again.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Always allowed for this routine" className="mt-3">
      <div className="text-[12px] text-ink">Always allowed for this routine</div>
      <div className="mt-0.5 text-[10.5px] leading-relaxed text-ink-secondary">
        {keys.length
          ? "Runs of this routine do these without asking. Each covers only the action, command or place you approved, and Murage still asks before sending to anyone new. Reading your keys still asks."
          : "Nothing yet. Choose Always allow for this routine on an approval from one of its runs."}
      </div>
      {error && <div role="alert" className="mt-1.5 text-[11px] text-danger">{error}</div>}
      {keys.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {keys.map((key) => {
            const grant = describeGrant(key, state.instances, routine.scriptApprovedAt?.[key]);
            // Rule 82d: the same plain names the card and "Saved for" use
            const label = grant.kind === "exact" ? [grant.command, grant.approved].filter(Boolean).join(" · ") : grantKeyWords(key);
            return (
              <li key={key} data-routine-grant={grant.kind} className="flex items-start justify-between gap-3 rounded-lg bg-panel px-3 py-2">
                <div className="min-w-0 flex-1">
                  {grant.kind === "exact" ? (
                    <>
                      <pre className="max-h-20 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] text-ink">{grant.command}</pre>
                      <div className="mt-0.5 break-words text-[11px] text-ink-secondary">In <span className="font-mono">{grant.folder}</span> · {grant.engine}</div>
                      {grant.approved && <div className="mt-0.5 text-[11px] text-ink-secondary">{grant.approved}</div>}
                    </>
                  ) : (
                    <div className="break-words text-[12px] text-ink">{label}</div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void remove(key)}
                  aria-label={`Remove always allow for ${label}`}
                  className="min-h-7 shrink-0 rounded-lg px-2 py-1 text-[11.5px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
                >
                  {busy === key ? "Removing…" : "Remove"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
