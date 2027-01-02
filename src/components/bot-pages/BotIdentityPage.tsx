// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { BotProfileAvatarCard } from "../BotProfileAvatarCard";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { botSettingsWord as word } from "../settings/bot-settings-words";
import { SettingsSection } from "./section";
import { ArchiveOrDeleteRow } from "./BotArchiveRow";
import { Field, inputCls } from "./field";
import type { BotPanelCtx } from "./context";

const starters = ["Brief", "Warm", "Playful", "Formal"] as const;

export function IdentityPart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, patch, persona, activeState, mascotMotion, dispatch } = ctx;
  const [undo, setUndo] = useState<{ bot: string; from: string; to: string } | null>(null);
  return (
    <SettingsSection id="identity" active={section}>
      <div id="bot-setting-avatar" data-setting="bot.identity.avatar">
        <BotProfileAvatarCard key={bot.id} bot={bot} activeState={activeState} mascotMotion={mascotMotion} onPatch={patch}
          active={section === undefined || section === "identity"}
          onVoice={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "voice" } })}>
          <div className="bot-look-card space-y-3.5 p-4">
            <div id="bot-setting-personality" data-setting="bot.identity.personality">
              <h3 className="mb-1.5 text-[13px] font-medium">{t("settings.bot.identity.personality")}</h3>
              <div role="group" aria-label={word("studioPersonalityStart")} className="mb-2 flex flex-wrap gap-1.5">
                {starters.map((starter) => {
                  const value = word(`studioPersonalityText${starter}`);
                  return <button key={starter} type="button" className="bot-studio-pill" aria-pressed={persona === value}
                    onClick={() => {
                      if (persona === value) return;
                      setUndo(previous => ({
                        bot: bot.id,
                        from: previous?.bot === bot.id && previous.to === persona ? previous.from : persona,
                        to: value,
                      }));
                      patch({ persona: value });
                    }}>
                    {word(`studioPersonality${starter}`)}
                  </button>;
                })}
                {undo?.bot === bot.id && persona === undo.to && <button type="button" className="bot-studio-pill"
                  onClick={() => { patch({ persona: undo.from }); setUndo(null); }}>{word("studioUndo")}</button>}
              </div>
              <textarea
                aria-label={t("settings.bot.identity.personality")}
                className={cn(inputCls, "min-h-[82px] resize-y")}
                maxLength={BOT_PROFILE_LIMITS.persona}
                placeholder={t("settings.bot.identity.personalityPlaceholder")}
                value={persona}
                onChange={(e) => { setUndo(null); patch({ persona: e.target.value }); }}
              />
              <div className="mt-1.5 flex items-start justify-between gap-3 text-[12px] text-ink-secondary">
                <p>{t("settings.bot.identity.personalityHint")}</p>
                <span className="shrink-0 tabular-nums">{persona.length}/{BOT_PROFILE_LIMITS.persona}</span>
              </div>
            </div>
            <div className="bot-studio-about">
              <div id="bot-setting-name" data-setting="bot.identity.name"><Field label={t("settings.bot.identity.name")}>
                <input className={inputCls} maxLength={BOT_PROFILE_LIMITS.name} value={bot.name}
                  onChange={(e) => patch({ name: e.target.value })} />
              </Field></div>
              <div id="bot-setting-title" data-setting="bot.identity.title"><Field label={t("settings.bot.identity.title")}>
                <input className={inputCls} maxLength={BOT_PROFILE_LIMITS.title} placeholder={t("settings.bot.identity.titlePlaceholder")}
                  value={bot.title} onChange={(e) => patch({ title: e.target.value })} />
              </Field></div>
            </div>
            <div id="bot-setting-instructions" data-setting="bot.identity.instructions"><Field label={t("settings.bot.identity.instructions")}>
              <textarea
                className={cn(inputCls, "min-h-[96px] resize-y")}
                maxLength={BOT_PROFILE_LIMITS.description}
                placeholder={t("settings.bot.identity.instructionsPlaceholder")}
                value={bot.description}
                disabled={bot.descriptionCut === true}
                onChange={(e) => patch({ description: e.target.value })}
              />
              <p className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">{t("settings.bot.identity.instructionsHint")}</p>
            </Field></div>
          </div>
          <ArchiveOrDeleteRow bot={bot} />
        </BotProfileAvatarCard>
      </div>
    </SettingsSection>
  );
}
