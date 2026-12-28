import { imeComposing } from "@/lib/composer-enter";
import { useRef, useState, type ReactNode } from "react";
import { useBotSettingsDraft } from "./bot-settings-drafts";
import { Check, ImagePlus, Loader2, Sparkles, Trash2 } from "lucide-react";

import { api, useStore, type Bot, type ConfigStatus } from "@/state/store";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { AVATAR_COPY, avatarGeneratorPlan, type AvatarGeneratorPlan } from "@/lib/avatar-generation";
import { cn } from "@/lib/cn";
import { languageCode, t } from "@/lib/i18n";
import { AVATAR_IMAGE_TYPE_ERROR, FILE_DROP_ZONE_ATTRIBUTE, avatarDropHandlers } from "@/lib/file-drop-zone";
import {
  PICKABLE_STATES,
  EMBER_COLORS,
  EMBER_COLOR_NAMES,
  type EmberMotion,
  type EmberState,
} from "@/lib/mascot";
import {
  AVATAR_FOCUS_CENTER,
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  BOT_AVATAR_CROPS,
  clampAvatarFocus,
  clampAvatarZoom,
  botAvatarUrlFromStoredPath,
  type BotAvatarCrop,
} from "../../shared/bot-avatar";
import { EmberAvatar } from "./Avatar";
import { ViewableBotAvatar } from "./BotAvatarViewer";
import { MASCOT_BODY_IDS, MASCOT_BODY_NAMES, botMascotBody } from "../../shared/mascot-bodies";
import { MASCOT_PROP_IDS, MASCOT_PROP_NAMES, botMascotProp } from "../../shared/mascot-props";

type AvatarPatch = Partial<
  Pick<Bot, "avatarCrop" | "avatarUrl" | "avatarZoom" | "avatarFocusX" | "avatarFocusY" | "color" | "mascotExpression" | "mascotBody" | "mascotProp">
>;

/** A new picture starts unzoomed and centred. */
export const AVATAR_FRAMING_RESET = { avatarZoom: AVATAR_ZOOM_MIN, avatarFocusX: AVATAR_FOCUS_CENTER, avatarFocusY: AVATAR_FOCUS_CENTER } as const;

const CROP_LABEL = {
  mascot: "Mascot",
  circle: "Circle",
  rounded: "Rounded",
  square: "Square",
} satisfies Record<BotAvatarCrop, string>;

export function BotProfileAvatarCard({
  bot,
  activeState,
  mascotMotion,
  onPatch,
}: {
  bot: Bot;
  activeState: EmberState;
  mascotMotion: { kind: Exclude<EmberMotion, "none">; nonce: number } | null;
  onPatch: (patch: AvatarPatch) => void;
}) {
  const { state, dispatch, flushBotPatches } = useStore();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [imageKey, setImageKey] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [direction, setDirection] = useState("");
  const [generating, setGenerating] = useState(false);
  useBotSettingsDraft("Appearance", Boolean(imageKey.trim() || direction.trim()), savingKey || uploading || generating);
  const [error, setError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const crop = bot.avatarCrop ?? "mascot";
  const english = languageCode() === "en";
  const propTitle = t("settings.appearance.prop.title");
  const none = t("settings.appearance.prop.none");
  const showsMascot = crop === "mascot" || !bot.avatarUrl;
  const cropRef = useRef(crop);
  cropRef.current = crop;
  const [lastAttemptFailed, setLastAttemptFailed] = useState(false);
  // `state.config` is null until GET /api/config answers. Both facts stay null
  // until then rather than defaulting to "no key", so a machine that has a Flux
  // key never shows another provider's name for a frame. See providerFor.
  const config = state.config;
  const plan = avatarGeneratorPlan({
    flux: config ? config.flux?.configured === true : null,
    openAiImageKey: config ? config.imageGen?.configured === true : null,
    lastAttemptFailed,
  });

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const saved = await imageAttachmentFromFile(file);
      if (!saved) throw new Error(AVATAR_IMAGE_TYPE_ERROR);
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw new Error("The uploaded image could not be used as an avatar");
      const latestCrop = cropRef.current;
      onPatch({ avatarUrl, avatarCrop: latestCrop === "mascot" ? "circle" : latestCrop, ...AVATAR_FRAMING_RESET });
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : String(uploadError));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const dropHandlers = avatarDropHandlers({
    disabled: uploading || generating,
    setDragActive,
    onFile: (file) => void upload(file),
    onError: setError,
  });

  const removeImage = () => {
    setError(null);
    onPatch({ avatarUrl: null, avatarCrop: "mascot" });
  };

  const saveImageKey = async () => {
    const key = imageKey.trim();
    if (!key) return;
    setSavingKey(true);
    setError(null);
    try {
      const status: ConfigStatus = window.muragebox?.setCredential
        ? await window.muragebox.setCredential("openaiImageApiKey", key)
        : await api("/api/config", {
            method: "PUT",
            body: JSON.stringify({ imageGen: { key } }),
          });
      dispatch({ type: "configStatus", config: status });
      setImageKey("");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSavingKey(false);
    }
  };

  const generate = async () => {
    setGenerating(true);
    setError(null);
    try {
      // Generation reads the bot's identity and crop server-side. Commit any
      // debounced profile edits first, then feed the generated avatar back
      // through the same serialized mutation lane as upload/remove.
      const cropAtStart = cropRef.current;
      await flushBotPatches(bot.id);
      const result: { avatarUrl: string; bot: Bot } = await api(`/api/bots/${bot.id}/avatar/generate`, {
        method: "POST",
        body: JSON.stringify({ prompt: direction.trim() }),
      });
      const latestCrop = cropRef.current;
      onPatch({
        avatarUrl: result.avatarUrl,
        ...AVATAR_FRAMING_RESET,
        avatarCrop:
          latestCrop === cropAtStart
            ? (result.bot.avatarCrop ?? "circle")
            : latestCrop,
      });
      setLastAttemptFailed(false);
    } catch (generateError) {
      setError(generateError instanceof Error ? generateError.message : String(generateError));
      // A failed attempt is what un-hides the OpenAI key drawer on a Flux
      // workspace. Flux answers 402 for an account that is not on a paid plan,
      // and this panel is the only place an OpenAI image key can be entered.
      setLastAttemptFailed(true);
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-hairline/40 bg-card">
      <div className="flex items-center justify-between border-b border-hairline/40 px-3 py-2.5">
        <span className="rounded-lg bg-control px-3 py-1.5 text-[14px] font-medium text-ink">Avatar</span>
        <button
          onClick={() => onPatch({ avatarCrop: "mascot", color: "orange", mascotExpression: null, mascotBody: "ember", mascotProp: null })}
          className="rounded-md px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
        >
          Reset mascot
        </button>
      </div>

      <div className="p-3">
        <AvatarDropZone active={dragActive} handlers={dropHandlers}>
          <ViewableBotAvatar
            onChangePicture={uploading || generating ? undefined : () => fileRef.current?.click()}
            bot={bot}
            state={activeState}
            size={112}
            motion={mascotMotion?.kind ?? "none"}
            motionKey={mascotMotion?.nonce ?? 0}
          />
        </AvatarDropZone>

        <div className="mt-2 flex gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            onChange={(event) => void upload(event.target.files?.[0])}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={uploading || generating}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
          >
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <ImagePlus size={14} />}
            Upload image
          </button>
          {bot.avatarUrl && (
            <button
              type="button"
              onClick={removeImage}
              disabled={uploading || generating}
              aria-label="Remove custom avatar image"
              title="Remove custom image"
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
        <div className="mt-1.5 text-[11.5px] text-ink-secondary">PNG, JPEG, GIF, or WebP · up to 10 MB · or drop one on the avatar</div>

        <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
          Shape
        </div>
        <div className="grid grid-cols-4 overflow-hidden rounded-lg border border-hairline/40">
          {BOT_AVATAR_CROPS.map((candidate, index) => (
            <button
              key={candidate}
              type="button"
              aria-pressed={crop === candidate}
              onClick={() => onPatch({ avatarCrop: candidate })}
              className={cn(
                "py-1.5 text-[12.5px]",
                index > 0 && "border-l border-hairline/40",
                crop === candidate ? "bg-control text-ink" : "text-ink-secondary hover:bg-control/60 hover:text-ink",
              )}
            >
              {CROP_LABEL[candidate]}
            </button>
          ))}
        </div>

        {crop !== "mascot" && bot.avatarUrl && (
          <div data-testid="avatar-framing">
            <div className="mb-2 mt-4 flex items-center text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              <span className="flex-1">Framing</span>
              <button
                type="button"
                className="rounded px-1 text-[12px] font-normal normal-case tracking-normal underline hover:no-underline"
                onClick={() => onPatch({ ...AVATAR_FRAMING_RESET })}
              >
                Reset
              </button>
            </div>
            {([
              ["avatarZoom", "Zoom", AVATAR_ZOOM_MIN, AVATAR_ZOOM_MAX, 0.05, clampAvatarZoom(bot.avatarZoom ?? AVATAR_ZOOM_MIN)],
              ["avatarFocusX", "Left to right", 0, 1, 0.01, clampAvatarFocus(bot.avatarFocusX ?? AVATAR_FOCUS_CENTER)],
              ["avatarFocusY", "Top to bottom", 0, 1, 0.01, clampAvatarFocus(bot.avatarFocusY ?? AVATAR_FOCUS_CENTER)],
            ] as const).map(([field, name, min, max, step, value]) => (
              <label key={field} className="mt-1.5 flex items-center gap-3 text-[12.5px] text-ink-secondary">
                <span className="w-24 shrink-0">{name}</span>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={value}
                  onChange={(event) => onPatch({ [field]: Number(event.target.value) })}
                  className="min-w-0 flex-1 accent-[var(--color-accent)]"
                />
              </label>
            ))}
          </div>
        )}

        {showsMascot && (
          <>
            <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Expression
            </div>
            <div className="grid grid-cols-5 gap-2">
              {PICKABLE_STATES.map((expression) => (
                <button
                  key={expression}
                  type="button"
                  aria-pressed={activeState === expression}
                  onClick={() => onPatch({ mascotExpression: expression })}
                  className={cn(
                    "flex h-[58px] items-center justify-center rounded-xl bg-inset transition-colors hover:bg-control",
                    activeState === expression && "ring-2 ring-accent-border",
                  )}
                  title={expression}
                  aria-label={`Use ${expression} expression`}
                >
                  <EmberAvatar color={bot.color} body={bot.mascotBody} state={expression} size={42} animated={false} />
                </button>
              ))}
            </div>
          </>
        )}

        <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
          Color
        </div>
        <div className="flex flex-wrap gap-2.5">
          {EMBER_COLOR_NAMES.map((color) => (
            <button
              key={color}
              type="button"
              aria-pressed={bot.color === color}
              onClick={() => onPatch({ color })}
              className={cn(
                "size-10 rounded-full border-2 border-transparent transition-transform hover:scale-110",
                bot.color === color && "ring-2 ring-accent-border ring-offset-2 ring-offset-card",
              )}
              style={{ backgroundColor: EMBER_COLORS[color] }}
              title={color}
              aria-label={`Use ${color} mascot color`}
            />
          ))}
        </div>

        {showsMascot && (
          <>
            <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Body
            </div>
            {/* Ten bodies is twice the expression row's five, so these tiles are
                half its height and the grid doubles to ten columns once the card
                is wide enough: one row on a desktop card, two at phone width.
                Shape only — the name rides on the tooltip and the label. */}
            <div role="group" aria-label="Mascot body" className="grid grid-cols-5 gap-1.5 sm:grid-cols-10">
              {MASCOT_BODY_IDS.map((body) => (
                <button
                  key={body}
                  type="button"
                  aria-pressed={botMascotBody(bot.mascotBody) === body}
                  onClick={() => onPatch({ mascotBody: body })}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-lg bg-inset transition-colors hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                    botMascotBody(bot.mascotBody) === body && "ring-2 ring-accent-border",
                  )}
                  title={MASCOT_BODY_NAMES[body]}
                  aria-label={`Use the ${MASCOT_BODY_NAMES[body]} body`}
                >
                  <EmberAvatar color={bot.color} body={body} state="idle" size={30} animated={false} trackPointer={false} />
                </button>
              ))}
            </div>

            {/* H63: one prop per bot, so bots in a team are easy to tell apart. None first, and the default. */}
            <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {propTitle}
            </div>
            <div role="group" aria-label={english ? "Mascot prop" : propTitle} className="grid grid-cols-7 gap-1.5">
              {[null, ...MASCOT_PROP_IDS].map((prop) => {
                const label = t(`settings.appearance.prop.${prop ?? "clear"}`);
                return (
                  <button
                    key={prop ?? "none"}
                    type="button"
                    aria-pressed={botMascotProp(bot.mascotProp) === prop}
                    onClick={() => onPatch({ mascotProp: prop })}
                    className={cn(
                      "flex aspect-square items-center justify-center rounded-lg bg-inset text-[12px] text-ink-secondary transition-colors hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                      botMascotProp(bot.mascotProp) === prop && "ring-2 ring-accent-border",
                    )}
                    title={prop ? (english ? MASCOT_PROP_NAMES[prop] : label) : none}
                    aria-label={label}
                  >
                    {prop ? <EmberAvatar color={bot.color} body={bot.mascotBody} prop={prop} state="idle" size={30} animated={false} trackPointer={false} /> : none}
                  </button>
                );
              })}
            </div>
          </>
        )}

        <AvatarGenerateSection
          plan={plan}
          direction={direction}
          onDirection={setDirection}
          directionPlaceholder={`Optional direction, e.g. \u201Ca calm navigator inspired by ${bot.title || bot.name}\u201D`}
          generating={generating}
          uploading={uploading}
          onGenerate={() => void generate()}
          imageKey={imageKey}
          onImageKey={setImageKey}
          savingKey={savingKey}
          onSaveKey={() => void saveImageKey()}
          onOpenSettings={() => dispatch({ type: "toggleAppSettings", open: true, section: "models" })}
        />

        {error && <div role="alert" className="mt-3 text-[12px] text-danger">{error}</div>}
      </div>
    </div>
  );
}

/**
 * The avatar preview doubles as a drop target for an image file. Pointer-only
 * convenience: the Upload image button stays the keyboard and screen-reader
 * path, so the zone adds no role or tab stop of its own.
 */
export function AvatarDropZone({
  active,
  handlers,
  children,
}: {
  active: boolean;
  handlers: ReturnType<typeof avatarDropHandlers>;
  children: ReactNode;
}) {
  return (
    <div
      {...{ [FILE_DROP_ZONE_ATTRIBUTE]: "avatar" }}
      data-drag-active={active ? "true" : undefined}
      onDragEnter={handlers.onDragEnter}
      onDragOver={handlers.onDragOver}
      onDragLeave={handlers.onDragLeave}
      onDrop={handlers.onDrop}
      className={cn(
        "relative flex justify-center rounded-xl border border-dashed py-3 transition-colors",
        active ? "border-accent bg-accent/5" : "border-transparent",
      )}
    >
      {children}
      {active && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-1.5 text-center text-[12px] font-medium text-ink"
        >
          Drop image to set avatar
        </div>
      )}
    </div>
  );
}

export interface AvatarGenerateSectionProps {
  plan: AvatarGeneratorPlan;
  direction: string;
  onDirection: (value: string) => void;
  directionPlaceholder: string;
  generating: boolean;
  uploading: boolean;
  onGenerate: () => void;
  imageKey: string;
  onImageKey: (value: string) => void;
  savingKey: boolean;
  onSaveKey: () => void;
  /** Opens Settings at Connections, where the single Flux key field lives. */
  onOpenSettings: () => void;
}

/**
 * Rendering only, so every state of the panel can be asserted without a store
 * or a DOM — the same split FluxInviteBody and SkillsBody use. Which state it
 * is in is `avatarGeneratorPlan`'s answer, never a condition written here.
 */
export function AvatarGenerateSection({
  plan,
  direction,
  onDirection,
  directionPlaceholder,
  generating,
  uploading,
  onGenerate,
  imageKey,
  onImageKey,
  savingKey,
  onSaveKey,
  onOpenSettings,
}: AvatarGenerateSectionProps) {
  const keyField = (placeholder: string, label: string, background: string) => (
    <div className="flex gap-2">
      <input
        type="password"
        value={imageKey}
        onChange={(event) => onImageKey(event.target.value)}
        onKeyDown={(event) => event.key === "Enter" && !imeComposing(event.nativeEvent) && onSaveKey()}
        placeholder={placeholder}
        aria-label={label}
        autoComplete="off"
        className={cn(
          "min-w-0 flex-1 rounded-lg border border-hairline/40 px-3 py-2 text-[12.5px] text-ink placeholder:text-ink-secondary focus:border-hairline focus:outline-none",
          background,
        )}
      />
      <button
        type="button"
        onClick={onSaveKey}
        disabled={savingKey || !imageKey.trim()}
        className="flex w-[72px] items-center justify-center gap-1.5 rounded-lg bg-control text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-50"
      >
        {savingKey ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} /> Save</>}
      </button>
    </div>
  );

  return (
    <div className="mt-5 border-t border-hairline/40 pt-4">
      <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
        <Sparkles size={14} className="text-accent" /> {plan.heading}
      </div>
      <div className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">{plan.body}</div>
      {plan.fluxHint && (
        <div className="mt-1.5 text-[11.5px] leading-relaxed text-ink-secondary">
          {plan.fluxHint}{" "}
          <button
            type="button"
            onClick={onOpenSettings}
            className="text-accent underline underline-offset-2 hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            {AVATAR_COPY.fluxHintAction}
          </button>
        </div>
      )}

      {plan.showKeyField && (
        <div className="mt-3">
          {keyField("Paste OpenAI image API key", "OpenAI image API key", "bg-inset")}
          <div className="mt-1.5 text-[11px] text-ink-secondary">Stored in the operating system's encrypted credential store in the installed app.</div>
        </div>
      )}

      {plan.canGenerate && (
        <div className="mt-3">
          <textarea
            value={direction}
            onChange={(event) => onDirection(event.target.value.slice(0, 400))}
            maxLength={400}
            placeholder={directionPlaceholder}
            aria-label="Avatar generation direction"
            className="min-h-[72px] w-full resize-none rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12.5px] text-ink placeholder:text-ink-secondary focus:border-hairline focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="text-[11px] tabular-nums text-ink-secondary">{direction.length}/400</span>
            <button
              type="button"
              onClick={onGenerate}
              disabled={generating || uploading}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {generating ? "Generating\u2026" : "Generate avatar"}
            </button>
          </div>
        </div>
      )}

      {plan.showKeyDrawer && (
        <details className="mt-3 rounded-lg border border-hairline/40 bg-inset px-3 py-2">
          <summary className="cursor-pointer text-[11.5px] text-ink-secondary">{AVATAR_COPY.keyDrawerLabel}</summary>
          <div className="mt-2">{keyField("Paste replacement key", "Replacement OpenAI image API key", "bg-card")}</div>
        </details>
      )}
    </div>
  );
}
