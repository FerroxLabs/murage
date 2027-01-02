import { imeComposing } from "@/lib/composer-enter";
import { useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useBotSettingsDraft } from "./bot-settings-drafts";
import { Check, ImagePlus, Loader2, Sparkles, Trash2, X } from "lucide-react";

import { api, useStore, type Bot, type ConfigStatus } from "@/state/store";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { AVATAR_COPY, avatarGeneratorPlan, type AvatarGeneratorPlan } from "@/lib/avatar-generation";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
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
  botAvatarProfile,
  botAvatarUrlFromStoredPath,
} from "../../shared/bot-avatar";
import { BotAvatar, EmberAvatar } from "./Avatar";
import { StudioVoiceSample } from "./BotVoiceSample";
import { BotSettingsStatus } from "./BotSettingsHeader";
import { botSettingsWord as word } from "./settings/bot-settings-words";
import { ViewableBotAvatar } from "./BotAvatarViewer";
import { MASCOT_BODY_IDS, botMascotBody } from "../../shared/mascot-bodies";
import { MASCOT_PROP_IDS, botMascotProp } from "../../shared/mascot-props";

type AvatarPatch = Partial<
  Pick<Bot, "avatarCrop" | "avatarUrl" | "avatarZoom" | "avatarFocusX" | "avatarFocusY" | "color" | "mascotExpression" | "mascotBody" | "mascotProp">
>;

/** A new picture starts unzoomed and centred. */
export const AVATAR_FRAMING_RESET = { avatarZoom: AVATAR_ZOOM_MIN, avatarFocusX: AVATAR_FOCUS_CENTER, avatarFocusY: AVATAR_FOCUS_CENTER } as const;

const MASCOT_RESET: AvatarPatch = { avatarCrop: "mascot", color: "orange", mascotExpression: null, mascotBody: "ember", mascotProp: null };

export function BotProfileAvatarCard({
  bot,
  activeState,
  mascotMotion,
  onPatch,
  children,
  active = true,
  onVoice,
}: {
  bot: Bot;
  activeState: EmberState;
  mascotMotion: { kind: Exclude<EmberMotion, "none">; nonce: number } | null;
  onPatch: (patch: AvatarPatch) => void;
  children?: ReactNode;
  active?: boolean;
  onVoice?: () => void;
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
  const hasPicture = Boolean(botAvatarProfile(bot).avatarUrl);
  const showsMascot = crop === "mascot" || !hasPicture;
  const [resetFrom, setResetFrom] = useState<AvatarPatch | null>(null);
  const pick = (patch: AvatarPatch) => {
    setResetFrom(null);
    onPatch(patch);
  };
  const reset = () => {
    setResetFrom(previous => previous ?? { avatarCrop: crop, color: bot.color, mascotExpression: bot.mascotExpression ?? null, mascotBody: bot.mascotBody ?? null, mascotProp: bot.mascotProp ?? null });
    onPatch(MASCOT_RESET);
  };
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
      pick({ avatarUrl, avatarCrop: latestCrop === "mascot" ? "circle" : latestCrop, ...AVATAR_FRAMING_RESET });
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
    pick({ avatarUrl: null, avatarCrop: "mascot" });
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
      pick({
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

  const name = bot.name;
  const labels = useId();
  return (
    <div className="bot-studio" style={{ "--bot-wash": EMBER_COLORS[bot.color] } as CSSProperties}>
      <section className="bot-studio-stage bot-look-card">
        <AvatarDropZone active={dragActive} handlers={dropHandlers}>
          <div className="bot-studio-face">
            <ViewableBotAvatar
              onChangePicture={uploading || generating ? undefined : () => fileRef.current?.click()}
              bot={bot}
              state={activeState}
              size={208}
              motion={mascotMotion?.kind ?? "none"}
              motionKey={mascotMotion?.nonce ?? 0}
            />
          </div>
        </AvatarDropZone>
        <div className="bot-studio-name">
          <h3 className="text-[24px] font-semibold leading-tight">{name}</h3>
          {bot.title && <p className="mt-1 text-[14px]">{bot.title}</p>}
          <BotSettingsStatus bot={bot} />
        </div>
        <div className="bot-studio-examples">
          <h4 className="text-[13px] font-semibold">{word("studioShowsUp", { name })}</h4>
          <div>
            <div className="mb-1 text-[12px]">{t("settings.sidebar.label")}</div>
            <div className="bot-studio-sidebar flex items-center gap-2 px-2.5 py-2">
              <span aria-hidden="true"><BotAvatar bot={bot} state={activeState} size={34} animated={false} /></span>
              <div><p className="text-[13px] font-semibold">{name}</p>{bot.title && <p className="text-[12px]">{bot.title}</p>}</div>
            </div>
          </div>
          <div>
            <div className="mb-1 text-[12px]">{word("studioChat")}</div>
            <div className="flex items-start gap-2">
              <span aria-hidden="true"><BotAvatar bot={bot} state={activeState} size={28} animated={false} /></span>
              <div className="bot-studio-chat min-w-0 flex-1 px-3 py-2 text-[13px]">
                <p className="font-semibold">{name}</p>
                <p>{word("studioChatSample")}</p>
              </div>
            </div>
          </div>
          {onVoice && <StudioVoiceSample bot={bot} active={active} onChange={onVoice} />}
        </div>
      </section>

      <div className="min-w-0 space-y-3.5">
        <div className="bot-look-card p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-[15px] font-semibold">{t("settings.appearance.title")}</h3>
            <div className="flex flex-wrap items-center gap-3 text-[13px]">
              {resetFrom && <button type="button" className="underline underline-offset-2" onClick={() => pick(resetFrom)}>{word("studioUndo")}</button>}
              <button type="button" onClick={reset} className="underline underline-offset-2">{word("studioResetMascot")}</button>
            </div>
          </div>

          <div className="bot-studio-label" id={`${labels}-shape`}>{word("studioShape")}</div>
          <div role="group" aria-labelledby={`${labels}-shape`} className="bot-studio-tiles bot-studio-shapes">
            {BOT_AVATAR_CROPS.map((candidate) => (
              <button key={candidate} type="button" aria-pressed={crop === candidate} onClick={() => pick({ avatarCrop: candidate })} className="bot-studio-tile">
                <span aria-hidden="true"><BotAvatar bot={{ ...bot, avatarCrop: candidate }} state={activeState} size={46} animated={false} trackPointer={false} /></span>
                <span>{word(`studioCrop_${candidate}`)}</span>
              </button>
            ))}
          </div>

          <div className="bot-studio-label" id={`${labels}-color`}>{word("studioColor")}</div>
          <div role="group" aria-labelledby={`${labels}-color`} className="flex flex-wrap gap-2.5">
            {EMBER_COLOR_NAMES.map((color) => (
              <button
                key={color}
                type="button"
                aria-pressed={bot.color === color}
                onClick={() => pick({ color })}
                className="bot-studio-swatch"
                style={{ backgroundColor: EMBER_COLORS[color] }}
                title={word(`studioColor_${color}`)}
                aria-label={word("studioUseColor", { color: word(`studioColor_${color}`) })}
              />
            ))}
          </div>

          <div className="bot-studio-picture">
            <div>
              <div className="bot-studio-label">{word("studioPicture")}</div>
              <div className="flex flex-wrap items-center gap-2">
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
                  onChange={(event) => void upload(event.target.files?.[0])} />
                <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading || generating} className="bot-look-action">
                  {uploading ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> : <ImagePlus size={14} />}
                  {word("studioUpload")}
                </button>
                {bot.avatarUrl && (
                  <button type="button" onClick={removeImage} disabled={uploading || generating} aria-label={word("studioRemove")} title={word("studioRemove")} className="bot-look-action">
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
              <p className="mt-2 text-[12px] text-ink-secondary">{word("studioUploadHint")}</p>
            </div>
            <div>
              <div className="bot-studio-label flex items-baseline justify-between gap-2">
                <span>{word("studioFraming")}</span>
                {!showsMascot && <button type="button" className="font-normal underline underline-offset-2" onClick={() => pick(AVATAR_FRAMING_RESET)}>{word("studioReset")}</button>}
              </div>
              {showsMascot ? <p className="text-[12px] text-ink-secondary">{word(hasPicture ? "studioFrameShape" : "studioFramePicture")}</p> : (
                <div data-testid="avatar-framing" className="space-y-1">
                  {([
                    ["avatarZoom", "studioZoom", AVATAR_ZOOM_MIN, AVATAR_ZOOM_MAX, 0.05, clampAvatarZoom(bot.avatarZoom ?? AVATAR_ZOOM_MIN)],
                    ["avatarFocusX", "studioFrameX", 0, 1, 0.01, clampAvatarFocus(bot.avatarFocusX ?? AVATAR_FOCUS_CENTER)],
                    ["avatarFocusY", "studioFrameY", 0, 1, 0.01, clampAvatarFocus(bot.avatarFocusY ?? AVATAR_FOCUS_CENTER)],
                  ] as const).map(([field, label, min, max, step, value]) => (
                    <label key={field} className="bot-studio-slider">
                      <span>{word(label)}</span>
                      <input type="range" min={min} max={max} step={step} value={value}
                        onChange={(event) => pick({ [field]: Number(event.target.value) })} />
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="bot-studio-label" id={`${labels}-body`}>{word("studioBody")}{!showsMascot && <span className="font-normal"> · {word("studioPictureBody", { name })}</span>}</div>
          <div role="group" aria-label={word("studioMascotBody")} aria-describedby={`${labels}-body`} className="bot-studio-tiles">
            {MASCOT_BODY_IDS.map((body) => {
              const label = word(`studioBody_${body}`);
              return <button key={body} type="button" aria-pressed={showsMascot && botMascotBody(bot.mascotBody) === body}
                onClick={() => pick({ avatarCrop: "mascot", mascotBody: body })} className="bot-studio-tile"
                title={label} aria-label={word("studioUseBody", { body: label })}>
                <span aria-hidden="true"><EmberAvatar color={bot.color} body={body} state="idle" size={38} animated={false} trackPointer={false} /></span>
                <span>{label}</span>
              </button>;
            })}
          </div>

          <div className="bot-studio-label" id={`${labels}-expression`}>{word("studioExpression")}</div>
          <div role="group" aria-labelledby={`${labels}-expression`} className="bot-studio-tiles">
            {PICKABLE_STATES.map((expression) => {
              const label = word(`studioFace_${expression}`);
              return <button key={expression} type="button" aria-pressed={showsMascot && bot.mascotExpression === expression}
                onClick={() => pick({ avatarCrop: "mascot", mascotExpression: expression })} className="bot-studio-tile"
                title={label} aria-label={label}>
                <span aria-hidden="true"><EmberAvatar color={bot.color} body={bot.mascotBody} state={expression} size={38} animated={false} trackPointer={false} /></span>
                <span>{label}</span>
              </button>;
            })}
          </div>
          <div className="mt-2 text-[12px] text-ink-secondary">
            {bot.mascotExpression ? <button type="button" className="underline underline-offset-2" onClick={() => pick({ mascotExpression: null })}>{word("studioUnpinFace", { name })}</button> :
              word("studioFollowFace", { name })}
          </div>

          <div className="bot-studio-label" id={`${labels}-prop`}>{word("studioProp")}</div>
          <div role="group" aria-labelledby={`${labels}-prop`} className="bot-studio-tiles bot-studio-props">
            {[null, ...MASCOT_PROP_IDS].map((prop) => {
              const label = prop ? word(`studioProp_${prop}`) : t("settings.appearance.prop.none");
              return <button key={prop ?? "none"} type="button" aria-pressed={showsMascot && botMascotProp(bot.mascotProp) === prop}
                onClick={() => pick({ avatarCrop: "mascot", mascotProp: prop })} className="bot-studio-tile"
                title={label} aria-label={label}>
                <span aria-hidden="true">{prop ? <EmberAvatar color={bot.color} body={bot.mascotBody} prop={prop} state="idle" size={38} animated={false} trackPointer={false} /> : <span className="grid size-[38px] place-items-center"><X size={16} /></span>}</span>
                <span>{label}</span>
              </button>;
            })}
          </div>
        </div>

        <AvatarGenerateSection
          plan={plan}
          direction={direction}
          onDirection={setDirection}
          directionPlaceholder={word("studioDirectionHint", { name: bot.title || bot.name })}
          generating={generating}
          uploading={uploading}
          onGenerate={() => void generate()}
          imageKey={imageKey}
          onImageKey={setImageKey}
          savingKey={savingKey}
          onSaveKey={() => void saveImageKey()}
          onOpenSettings={() => dispatch({ type: "toggleAppSettings", open: true, section: "models" })}
        />

        {error && <div role="alert" className="bot-look-card p-3 text-[12px] text-danger">{error}</div>}
        {children}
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
          {word("studioDrop")}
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
        {savingKey ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : <><Check size={13} /> Save</>}
      </button>
    </div>
  );

  return (
    <div className="bot-look-card p-4">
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
            className="min-h-[92px] w-full resize-y rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12.5px] text-ink placeholder:text-ink-secondary focus:border-hairline focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="text-[11px] tabular-nums text-ink-secondary">{direction.length}/400</span>
            <button
              type="button"
              onClick={onGenerate}
              disabled={generating || uploading}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12.5px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50"
            >
              {generating ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : <Sparkles size={13} />}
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
