// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings v10 B0: moved out of SettingsPanel.tsx verbatim (behaviour unchanged).
import { ModelRouteRow } from "../ModelRouteRow";
import { ModelPicker } from "../ModelPicker";
import { BotFollowModelRow, LimitBackupRow } from "../BotModelRows";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { effortChoices } from "@/lib/effort-label";
import { useSurfaceState } from "@/lib/use-surface";
import { useKeptChats } from "../settings/settings-problems";
import { SettingsSection } from "./section";
import type { BotPanelCtx } from "./context";
// The effort words and "An account you removed" are in the lazy pack; a bot's settings can open before the app's own.
import "@/lib/settings-copy";

export function ModelPart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, desktop, dispatch, engine } = ctx;
  const kept = useKeptChats(bot);
  // The server refuses the change from a paired phone, as it does while the bot works.
  const surface = useSurfaceState(), elsewhere = surface.confirmed && surface.desktop === false;
  // A saved level the engine no longer lists stays shown and pressed, even when it lists none (same rule as the Thinking picker).
  const effortLevels = engine?.capabilities?.effortLevels ?? [];
  const savedEffort = bot.modelSelection.effort;
  return (
    <>
          <SettingsSection id="model" active={section}>
          <div id="bot-setting-model" data-setting="bot.model.model" className="rounded-xl bg-card p-4">
            <ModelRouteRow engine={engine} selection={bot.modelSelection} manage={() => dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "engines-heading" })} className="mb-3" />
            <ModelPicker
              bot={bot}
              contained
              onSaved={kept.saved}
              label={
                <div>
                  <div className="text-[15px] font-medium text-ink">{t("settings.bot.model.title")}</div>
                  <div className="mt-0.5 text-[13px] text-ink-secondary">
                    {t("slik.botModelDetail")}
                  </div>
                </div>
              }
            />
            <BotFollowModelRow bot={bot} own={kept.keeps} />
          </div>
          <div id="bot-setting-backup" data-setting="bot.model.backup" className="empty:hidden">{desktop && <LimitBackupRow key={bot.id} bot={bot} />}</div>

          {!!engine && (effortLevels.length > 0 || !!savedEffort) && (
            <div id="bot-setting-effort" data-setting="bot.model.effort" className="rounded-xl bg-card p-4">
              <div className="text-[15px] font-medium text-ink">{t("settings.bot.effort.title")}</div>
              {/* Says what the app does, not what the engine ends up at:
                  Codex applies a level to the whole thread and has no way to
                  take one back, so "currently: engine default" was a promise
                  we could not keep for a thread that had already been sent
                  one. Sending nothing is true on every engine. */}
              <div className="mt-0.5 text-[13px] text-ink-secondary">
                {elsewhere ? t("canTalk.desktopOnly") : bot.busy ? sw("picker.busy", { bot: bot.name }) : bot.modelSelection.effort ? t("settings.bot.effort.note") : t("settings.bot.effort.noteEngineDecides")}
              </div>
              <div className="mt-3 flex overflow-hidden rounded-lg border border-hairline/40">
                {effortChoices(sw("picker.effort.default"), effortLevels, savedEffort).map(({ value, label }, i) => (
                  <button
                    key={value || "default"}
                    aria-pressed={(savedEffort ?? "") === value}
                    disabled={bot.busy || elsewhere}
                    onClick={() => dispatch({ type: "setEffort", botId: bot.id, effort: (value || undefined) as typeof savedEffort })}
                    className={cn(
                      "flex-1 py-1.5 text-[13px] capitalize disabled:opacity-45",
                      i > 0 && "border-l border-hairline/40",
                      (savedEffort ?? "") === value
                        ? "bg-control text-ink"
                        : "text-ink-secondary hover:bg-control/60 hover:text-ink",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          </SettingsSection>
    </>
  );
}
