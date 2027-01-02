// This chat card embeds only what the maker's display setting allows.
// Open uses the working file while it is current, otherwise its saved version.
//
// What a card will not do:
// - Fetch bytes without a capability. Image and player bytes come only from
//   the URL the media resolver issued for this exact saved version (F5-T1,
//   U-03): a same-origin byte route carrying a short-lived capability. The
//   card never builds a bytes URL, never uses a data: URL for a saved image
//   and never reads a path.
// - Reach across conversations. It asks about the artifact ids the server put
//   on this message, by id; the harness authorizes each one by the scopes the
//   Files section already uses.
// - Render a whole document. Text is bounded: a first slice, "Show more" up
//   to a fixed ceiling, and the working file in the pane (Open here) or a
//   Download for the rest.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, FolderOpen, MoreHorizontal, Pause, Play } from "lucide-react";
import { api, useStore } from "@/state/store";
import { mediaHintForPath } from "@/lib/composer-attachments";
import { artifactReferenceSource } from "@/lib/image-reference";
import { t } from "@/lib/i18n";
import { useDesktopSurface } from "@/lib/use-surface";
import { isMarkdownPath } from "@/lib/workspace-pane";
import { ChatMarkdown, CodeBlock } from "./ChatMarkdown";
import { ArtifactCard, artifactNativeAction, artifactPreviewHtml, downloadSavedArtifact, openFiles } from "./Files";
import { ImageMedia, type ImageMediaItem } from "./ImageMedia";
import { MediaPlayerCard, MediaUnplayableCard, unplayableMessage, type MediaSource } from "./MediaPlayer";
import type { MediaUnplayableReason } from "@/lib/media-resolve";
import { isMediaCapabilityToken, MEDIA_CAPABILITY_QUERY_PARAM, MEDIA_ROUTES, type MediaAsset, type MediaResolveResponse } from "../../shared/media-assets";
import { fileDisplayFor, SUMMARY_LINE_LIMIT, SUMMARY_POINT_LIMIT, type FileDisplay } from "../../shared/file-display";
import type { Artifact, ArtifactPreview } from "../../shared/artifacts";
import { SandboxedFrame } from "./SandboxedFrame";
import { fetchRemoteVoiceNote } from "@/lib/voice-note-audio";
import { reportSaveFailure, saveBlob } from "@/lib/save-file";
import { VOICE_NOTE_AUDIO_TYPES } from "../../shared/voice-note-audio";
import { useSanitizerReady } from "@/lib/trusted-html";

// ── Pure rules (tested without a DOM) ────────────────────────────────────

/** What a card embeds for one saved version. `none` keeps today's buttons. */
export type ArtifactInlineKind = "image" | "audio" | "video" | "markdown" | "code" | "html" | "none";

/** Decided from what the server registered (kind, filename, saved state),
 * never from bytes: the bytes are only asked for once this says so. */
export function artifactInlineKind(artifact: Pick<Artifact, "kind" | "filename" | "savedState">): ArtifactInlineKind {
  if (artifact.savedState !== "available") return "none";
  if (artifact.kind === "image") return "image";
  if (artifact.kind === "html") return "html";
  if (artifact.kind === "text") return isMarkdownPath(artifact.filename) ? "markdown" : "code";
  // The server files audio and video under "other"; the container name says
  // whether a player is worth asking for. The resolver sniffs the bytes.
  const hint = mediaHintForPath(artifact.filename);
  return hint ? hint.kind : "none";
}

/** The shiki language for a text artifact, from its extension. */
export function artifactCodeLanguage(filename: string): string {
  const match = /\.([a-z0-9]{1,12})$/i.exec(filename);
  const extension = match ? match[1]!.toLowerCase() : "";
  if (extension === "txt" || extension === "") return "text";
  return extension;
}

/** First slice of a text preview, then up to a ceiling on Show more. */
export const ARTIFACT_INLINE_COLLAPSED_CHARS = 2_048;
export const ARTIFACT_INLINE_EXPANDED_CHARS = 262_144;

export interface ArtifactTextSlice { text: string; truncated: boolean; expandable: boolean }

/** Bound a document for the card. A cut lands on a line boundary when one is
 * near, so a heading or fence is not sliced in half. `expandable` says a
 * Show more would reveal anything the ceiling still allows. */
export function artifactTextSlice(content: string, expanded: boolean): ArtifactTextSlice {
  const limit = expanded ? ARTIFACT_INLINE_EXPANDED_CHARS : ARTIFACT_INLINE_COLLAPSED_CHARS;
  if (content.length <= limit) return { text: content, truncated: false, expandable: false };
  const newline = content.lastIndexOf("\n", limit);
  const cut = newline > limit / 2 ? newline : limit;
  return { text: content.slice(0, cut), truncated: true, expandable: !expanded };
}

/** Accept a resolver answer only when it is a ready asset with a byte URL on
 * this harness's own route carrying a capability (U-03). Anything else —
 * a path, a data: URL, a bare bytes URL, another origin — is refused and the
 * card falls back rather than fetching. */
export function acceptedArtifactMedia(response: MediaResolveResponse | null | undefined): { asset: MediaAsset; url: string; expiresAt?: number } | null {
  const asset = response?.asset, url = response?.url;
  if (!asset || typeof asset.id !== "string" || asset.availability !== "ready" || typeof url !== "string") return null;
  if (!url.startsWith(`${MEDIA_ROUTES.bytes}/`)) return null;
  let cap: string | null;
  try { cap = new URL(url, "http://murage.invalid").searchParams.get(MEDIA_CAPABILITY_QUERY_PARAM); } catch { return null; }
  if (!isMediaCapabilityToken(cap)) return null;
  return { asset, url, ...(typeof response.expiresAt === "number" ? { expiresAt: response.expiresAt } : {}) };
}

/** The saved image, keyed by its pinned digest, reading the capability URL
 * the resolver issued. Same lightbox, same "Use as reference" rule as the
 * Files preview. */
export function artifactMediaImageItem(artifact: Pick<Artifact, "id" | "name" | "sha256" | "mime" | "bytes" | "threadId" | "botId">, url: string): ImageMediaItem {
  const source = artifactReferenceSource(artifact);
  return {
    id: `artifact:${artifact.id}:${artifact.sha256}`, src: url, name: artifact.name, alt: artifact.name, source: "artifact", download: true,
    ...(source ? { reference: { source, threadId: artifact.threadId, botId: artifact.botId } } : {}),
  };
}

function unplayableReasonFor(asset: MediaAsset): MediaUnplayableReason {
  if (asset.availability === "missing") return "missing";
  if (asset.availability === "changed") return "changed";
  if (asset.availability === "denied") return "denied";
  return "unsupported";
}

// ── Inline content ───────────────────────────────────────────────────────

type Inline =
  | { status: "loading" }
  | { status: "image"; item: ImageMediaItem }
  | { status: "player"; asset: MediaAsset; url: string; expiresAt?: number }
  | { status: "unplayable"; asset: MediaAsset; reason: MediaUnplayableReason }
  | { status: "summary"; lines: string[]; more: boolean }
  | { status: "text"; content: string }
  | { status: "html"; content: string }
  | { status: "empty" | "failed" };

const resolveArtifactMedia = (artifactId: string, signal?: AbortSignal) =>
  api(MEDIA_ROUTES.resolve, { method: "POST", body: JSON.stringify({ ref: { source: "artifact", artifactId } }), signal }) as Promise<MediaResolveResponse>;

const link = "rounded px-1.5 py-0.5 text-[12px] text-accent underline decoration-accent/40 hover:decoration-accent focus-visible:outline-2 focus-visible:outline-focus";

function BoundedText({ artifact, content, kind, onShowLess }: { artifact: Artifact; content: string; kind: "markdown" | "code"; onShowLess?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const slice = useMemo(() => artifactTextSlice(content, expanded), [content, expanded]);
  const less = onShowLess ?? (expanded ? () => setExpanded(false) : undefined);
  const scope = useMemo(() => ({ botId: artifact.botId, threadId: artifact.threadId }), [artifact.botId, artifact.threadId]);
  return (
    <div data-artifact-inline={kind} data-artifact-inline-expanded={expanded ? "true" : "false"}>
      {kind === "markdown"
        ? <div className="rounded-lg border border-hairline/40 bg-panel px-3 py-2 text-[13px]"><ChatMarkdown text={slice.text} scope={scope} /></div>
        : <CodeBlock code={slice.text} lang={artifactCodeLanguage(artifact.filename)} streaming={false} />}
      {(slice.truncated || less) && (
        <p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[12px] text-ink-secondary">
          {slice.truncated && <span>{t("artifactCard.truncated", { shown: Math.round(slice.text.length / 1024).toLocaleString(), total: Math.max(1, Math.round(content.length / 1024)).toLocaleString() })}</span>}
          {slice.expandable && <button type="button" className={link} onClick={() => setExpanded(true)}>{t("artifactCard.showMore")}</button>}
          {less && <button type="button" className={link} onClick={less}>{t("artifactCard.showLess")}</button>}
        </p>
      )}
    </div>
  );
}

function HtmlFrame({ artifact, content }: { artifact: Artifact; content: string }) {
  const sanitizer = useSanitizerReady(); // markup made before the sanitizer loaded is empty: draw again when it arrives
  const [large, setLarge] = useState(false);
  const html = useMemo(() => artifactPreviewHtml(content), [content, sanitizer]);
  return (
    <div data-artifact-inline="html">
      <SandboxedFrame title={t("artifactCard.htmlFrame", { name: artifact.name })} sandbox="" referrerPolicy="no-referrer" html={html}
        className={`w-full rounded-lg bg-white ${large ? "h-[560px]" : "h-72"}`} />
      <p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[12px] text-ink-secondary">
        <span>{t("artifactCard.htmlNote")}</span>
        <button type="button" className={link} onClick={() => setLarge(value => !value)}>{large ? t("artifactCard.smaller") : t("artifactCard.larger")}</button>
      </p>
    </div>
  );
}

export function InlineArtifactCard({ artifact, start, busy, onDownload, onNativeAction, onOpenHere }: {
  artifact: Artifact; start: FileDisplay | undefined; busy: boolean; onDownload: () => void;
  onNativeAction?: (file: Artifact, operation: "open" | "reveal") => void; onOpenHere?: () => void;
}) {
  const kind = artifactInlineKind(artifact);
  const isText = kind === "markdown" || kind === "code";
  const [level, setLevel] = useState(start ?? "card");
  const [answer, setAnswer] = useState<{ level: FileDisplay; inline: Inline }>();
  const [summary, setSummary] = useState<Extract<Inline, { status: "summary" }>>();
  const [expandFailed, setExpandFailed] = useState(false);
  const shouldLoad = start !== undefined && artifact.savedState === "available" && (
    kind === "image" || (level === "summary" && (isText || kind === "audio" || kind === "video")) || (level === "full" && kind !== "none")
  );
  useEffect(() => {
    if (!shouldLoad || (level === "summary" && summary)) return;
    const controller = new AbortController();
    const settle = (inline: Inline) => setAnswer({ level, inline });
    const fail = () => {
      if (level === "full" && start === "summary") {
        setExpandFailed(true);
        setLevel(start);
      } else settle({ status: "failed" });
    };
    void (async () => {
      try {
        if (kind === "image" || kind === "audio" || kind === "video") {
          const response = await resolveArtifactMedia(artifact.id, controller.signal);
          if (controller.signal.aborted) return;
          const accepted = acceptedArtifactMedia(response);
          if (accepted && kind === "image" && accepted.asset.kind === "image") { settle({ status: "image", item: artifactMediaImageItem(artifact, accepted.url) }); return; }
          if (accepted && kind !== "image" && (accepted.asset.kind === "audio" || accepted.asset.kind === "video")) { settle({ status: "player", ...accepted }); return; }
          if (kind !== "image" && response?.asset && typeof response.asset.id === "string") { settle({ status: "unplayable", asset: response.asset, reason: unplayableReasonFor(response.asset) }); return; }
          fail();
          return;
        }
        const head = level === "summary";
        const signal = head ? AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) : controller.signal;
        const preview = await api(`/api/artifacts/${artifact.id}/preview${head ? "?head=1" : ""}`, { signal }) as ArtifactPreview;
        if (controller.signal.aborted) return;
        if (preview.mode === "download") {
          if (head) settle({ status: "empty" });
          else fail();
          return;
        }
        if (head) {
          const { lines, more } = preview;
          if (preview.mode === "text" && Array.isArray(lines) && lines.length <= SUMMARY_LINE_LIMIT && typeof more === "boolean"
            && lines.every(line => typeof line === "string" && line.length <= 2 * SUMMARY_POINT_LIMIT && [...line].length <= SUMMARY_POINT_LIMIT)) {
            setSummary({ status: "summary", lines, more });
          } else fail();
          return;
        }
        if (kind === "html" && preview.mode === "html" && typeof preview.content === "string") { settle({ status: "html", content: preview.content }); return; }
        if (isText && preview.mode === "text" && typeof preview.content === "string") {
          settle({ status: "text", content: preview.content });
          return;
        }
        fail();
      } catch { if (!controller.signal.aborted) fail(); }
    })();
    return () => controller.abort();
  }, [artifact, isText, kind, level, shouldLoad, start, summary]);
  // A player whose capability expired asks for a fresh one for the same
  // pinned version; anything but a ready answer ends playback truthfully.
  const refresh = useCallback(async (): Promise<MediaSource | null> => {
    try {
      const accepted = acceptedArtifactMedia(await resolveArtifactMedia(artifact.id));
      if (accepted && (accepted.asset.kind === "audio" || accepted.asset.kind === "video")) return { url: accepted.url, ...(accepted.expiresAt !== undefined ? { expiresAt: accepted.expiresAt } : {}) };
    } catch { /* falls through */ }
    return null;
  }, [artifact.id]);

  const inline: Inline | undefined = level === "summary" && summary ? summary
    : answer?.level === level ? answer.inline : shouldLoad ? { status: "loading" } : undefined;
  const failed = expandFailed || inline?.status === "failed";
  const changeLevel = (next: FileDisplay) => {
    setAnswer(undefined);
    setExpandFailed(false);
    setLevel(next);
  };
  let content: ReactNode;
  switch (inline?.status) {
    case "loading": content = <p role="status" className="text-[12px] text-ink-secondary" data-artifact-inline="loading">{t("artifactCard.loading")}</p>; break;
    case "image": content = <div data-artifact-inline="image"><ImageMedia item={inline.item} className="rounded-lg border border-hairline/40 bg-panel" imgClassName={level === "full" ? "max-h-80 object-contain" : "max-h-24 object-contain"} /></div>; break;
    case "player": content = <div data-artifact-inline={inline.asset.kind}><MediaPlayerCard key={`${inline.asset.id}:${inline.asset.revision ?? ""}`} asset={inline.asset} url={inline.url} expiresAt={inline.expiresAt} refresh={refresh} /></div>; break;
    case "unplayable": content = <div data-artifact-inline={inline.asset.kind}><MediaUnplayableCard asset={inline.asset} reason={unplayableMessage(inline.reason)} /></div>; break;
    case "summary": content = <>
      {inline.lines.length > 0 && <div data-artifact-inline="summary" className="rounded-lg bg-panel px-2 py-1 text-[13px]">
        {kind === "markdown"
          ? <ChatMarkdown text={inline.lines.join("\n")} summary />
          : inline.lines.map((line, index) => <div key={index} className="truncate whitespace-pre">{line}</div>)}
      </div>}
      {inline.more && <button type="button" className={link} onClick={() => changeLevel("full")}>{t("artifactCard.showMore")}</button>}
    </>; break;
    case "text": content = <BoundedText artifact={artifact} content={inline.content} kind={kind === "markdown" ? "markdown" : "code"} onShowLess={start === "summary" ? () => changeLevel(start) : undefined} />; break;
    case "html": content = <HtmlFrame artifact={artifact} content={inline.content} />; break;
    default: content = null; break;
  }
  if (level === "summary" && kind === "html" && artifact.savedState === "available") content = <button type="button" className={link} onClick={() => changeLevel("full")}>{t("fileDisplay.showPreview")}</button>;
  if (level === "full" && start === "summary" && inline?.status !== "text") content = <>{content}<button type="button" className={link} onClick={() => changeLevel(start)}>{t("artifactCard.showLess")}</button></>;
  return <ArtifactCard compact artifact={artifact} busy={busy}
    inline={content}
    inlineNote={failed ? t("artifactCard.previewFailed") : undefined}
    onPreview={() => openFiles({ artifactId: artifact.id, botId: artifact.botId })}
    onOpenHere={onOpenHere}
    onDownload={onDownload}
    onNativeAction={onNativeAction} />;
}

const clock = (seconds: number) => {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/**
 * A voice note (server/voice/voice-notes.ts), shown as one: play, progress
 * and length, with Download and Show in folder behind the menu. The owner,
 * on seeing the full file card: "that's way too much for a voice note".
 * The words are the message itself, so nothing else is said here.
 *
 * This draws the player for an audio URL some door already proved; where the
 * URL comes from is the wrapper's job (VoiceNoteBubble on the desktop,
 * RemoteVoiceNoteBubble everywhere else). Download is always the wrapper's
 * `onDownload`: the player itself never points a link at its audio URL, so a
 * harness path can never load here without the proof its door supplies.
 */
export function VoiceNotePlayer({ id, url, unavailable = false, busy, onDownload, onReveal }: {
  id: string; url: string | null; unavailable?: boolean; busy: boolean; onDownload?: () => void; onReveal?: () => void;
}) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState(0);
  useEffect(() => { setFailed(false); setPlaying(false); setAt(0); setLength(0); }, [url]);
  const broken = failed || unavailable;
  const toggle = () => {
    const element = audio.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => setFailed(true)); else element.pause();
  };
  const seek = (event: React.MouseEvent<HTMLDivElement>) => {
    const element = audio.current;
    if (!element || !length) return;
    const box = event.currentTarget.getBoundingClientRect();
    element.currentTime = Math.min(length, Math.max(0, ((event.clientX - box.left) / box.width) * length));
  };
  const menuItem = "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12px] text-ink hover:bg-raised disabled:opacity-50";
  return <div className="mt-2 flex max-w-[360px] items-center gap-2.5 rounded-full border border-hairline/40 bg-inset py-1.5 pl-1.5 pr-2" data-voice-note={id}>
    {url && !unavailable && <audio ref={audio} src={url} preload="metadata"
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setAt(0); }}
      onTimeUpdate={event => setAt(event.currentTarget.currentTime)}
      onLoadedMetadata={event => setLength(event.currentTarget.duration)} onError={() => setFailed(true)} />}
    <button type="button" onClick={toggle} disabled={!url || broken} aria-label={playing ? t("voiceNote.pause") : t("voiceNote.play")}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white hover:brightness-110 disabled:opacity-40">
      {playing ? <Pause size={14} /> : <Play size={14} className="translate-x-px" />}
    </button>
    <div role="slider" aria-label={t("voiceNote.position")} aria-valuemin={0} aria-valuemax={Math.round(length)} aria-valuenow={Math.round(at)} tabIndex={-1}
      onClick={seek} className="relative h-1.5 min-w-[120px] flex-1 cursor-pointer rounded-full bg-control">
      <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${length ? Math.min(100, (at / length) * 100) : 0}%` }} />
    </div>
    <span className="w-9 shrink-0 text-right text-[11.5px] tabular-nums text-ink-secondary">{broken ? "–" : clock(playing || at ? at : length)}</span>
    {(onDownload || onReveal) && <details className="relative">
      <summary aria-label={t("voiceNote.more")} className="list-none cursor-pointer rounded-full p-1 text-ink-secondary hover:bg-raised hover:text-ink"><MoreHorizontal size={15} /></summary>
      <div className="absolute right-0 top-full z-20 mt-1 w-[170px] rounded-xl border border-hairline/50 bg-card p-1.5 shadow-2xl">
        {onDownload && <button type="button" disabled={busy} onClick={onDownload} className={menuItem}><Download size={13} />{t("voiceNote.download")}</button>}
        {onReveal && <button type="button" disabled={busy} onClick={onReveal} className={menuItem}><FolderOpen size={13} />{t("voiceNote.reveal")}</button>}
      </div>
    </details>}
  </div>;
}

/** The desktop's voice note: the audio URL comes from the media resolver,
 * a capability for this exact saved version (U-03). */
export function VoiceNoteBubble({ artifact, busy, onDownload, onReveal }: {
  artifact: Artifact; busy: boolean; onDownload: () => void; onReveal?: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setUrl(null); setFailed(false);
    void resolveArtifactMedia(artifact.id, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      const accepted = acceptedArtifactMedia(response);
      if (accepted && accepted.asset.kind === "audio") setUrl(accepted.url); else setFailed(true);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [artifact.id]);
  return <VoiceNotePlayer id={artifact.id} url={url} unavailable={failed} busy={busy} onDownload={onDownload} onReveal={onReveal} />;
}

/** The file extension a downloaded voice note is saved with, by its type. */
export function voiceNoteDownloadName(type: string): string {
  const extension = Object.entries(VOICE_NOTE_AUDIO_TYPES).find(([, mime]) => mime === type)?.[0] ?? "mp3";
  return `voice-note.${extension}`;
}

/**
 * A voice note on a door that is not the desktop (the phone, the browser door,
 * the phone app). These doors never see Files, so the card cannot ask what a
 * saved file is; it asks the conversation's own route for this message's
 * voice note instead (src/lib/voice-note-audio.ts). Nothing is drawn until the
 * harness says this message holds one, so another saved file never flashes a
 * player. The audio is held as a blob made here and let go on unmount.
 */
export function RemoteVoiceNoteBubble({ threadId, messageId }: { threadId: string; messageId: string }) {
  const [note, setNote] = useState<{ key: string; url: string | null; blob: Blob | null; unavailable: boolean } | null>(null);
  const key = `${threadId}:${messageId}`;
  useEffect(() => {
    const controller = new AbortController();
    let made: string | null = null;
    setNote(null);
    void fetchRemoteVoiceNote(threadId, messageId, controller.signal).then(answer => {
      if (controller.signal.aborted) return;
      if (answer.status === "audio") {
        made = URL.createObjectURL(answer.blob);
        setNote({ key, url: made, blob: answer.blob, unavailable: false });
      } else if (answer.status === "unavailable") setNote({ key, url: null, blob: null, unavailable: true });
    }, () => { /* offline or aborted: the words still show */ });
    return () => { controller.abort(); if (made) URL.revokeObjectURL(made); };
  }, [threadId, messageId, key]);
  if (!note || note.key !== key) return null;
  // Download saves the bytes already fetched, through the one save door
  // (src/lib/save-file.ts): the phone app's native save where it exists, a
  // download of a fresh blob: URL everywhere else. No harness URL is loaded.
  const held = note.blob;
  const onDownload = held ? () => { void saveBlob(held, voiceNoteDownloadName(held.type)).catch(reportSaveFailure); } : undefined;
  return <VoiceNotePlayer id={messageId} url={note.url} unavailable={note.unavailable} busy={false} onDownload={onDownload} />;
}

/** Files said no to this door (403 on a saved file's metadata, the Cloud
 * home's answer to a scope that may not open Files): the door is not one
 * that opens Files, whatever its settings surface says. A 404 stays an error:
 * on the desktop it means that one file is gone. */
export function filesRefused(reason: unknown): boolean {
  return (reason as { status?: unknown } | null)?.status === 403;
}

/** IDs are supplied only by the server after registration; never parse paths
 * or prose into cards. Metadata reads do not fetch or execute file content. */
export function ArtifactCards({ ids, voiceNote }: { ids: string[]; /** The message these ids came on, so a door that is not the desktop can still play its voice note. */ voiceNote?: { threadId: string; messageId: string } }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [loaded, setLoaded] = useState<{ key: string; artifacts: Artifact[] }>();
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const key = [...new Set(ids.filter(id => /^[a-f0-9-]{36}$/.test(id)))].slice(0, 20).join(",");
  useEffect(() => {
    setLoaded(undefined); setRefused(false);
    if (desktop !== true || !key) return;
    const controller = new AbortController(); setError(null);
    void Promise.all(key.split(",").map(id => api(`/api/artifacts/${id}`, { signal: controller.signal }))).then(values => {
      if (!controller.signal.aborted) setLoaded({ key, artifacts: values.map(value => value.artifact as Artifact) });
    }).catch(reason => {
      if (controller.signal.aborted) return;
      // A door answered "desktop" for its settings that still may not open
      // Files (a Cloud remembered-owner or chat-only browser): play the voice
      // note from the conversation instead of showing a refusal.
      if (filesRefused(reason)) { setRefused(true); return; }
      setError(reason instanceof Error ? reason.message : "Saved files could not load.");
    });
    return () => controller.abort();
  }, [key, desktop]);
  const action = async (operation: () => Promise<void>) => {
    setBusy(true); setError(null); try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : "The file could not be opened."); } finally { setBusy(false); }
  };
  // Not the desktop: Files is not reachable from this door, so saved-file
  // cards stay off. A voice note still plays, from the conversation's own
  // route. Undefined (not asked yet) draws nothing, the neutral thing.
  if (desktop === false || refused) return voiceNote && key ? <div className="mt-3 space-y-2"><RemoteVoiceNoteBubble threadId={voiceNote.threadId} messageId={voiceNote.messageId} /></div> : null;
  if (desktop !== true) return null;
  const native = artifactNativeAction();
  return <div className="mt-3 space-y-2" aria-label="Saved files">
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    {loaded?.key === key && loaded.artifacts.map(artifact => {
      const start = state.config === null ? undefined : fileDisplayFor(state.bots.find(bot => bot.id === artifact.botId), state.config.features);
      return artifact.producer === "voice-note" && artifact.savedState === "available"
      ? <VoiceNoteBubble key={artifact.id} artifact={artifact} busy={busy}
          onDownload={() => { void action(() => downloadSavedArtifact(artifact)); }}
          onReveal={native ? () => { void action(() => native(artifact, "reveal")); } : undefined} />
      : <InlineArtifactCard key={`${artifact.id}:${artifact.sha256}:${artifact.savedState}:${start}`} artifact={artifact} start={start} busy={busy}
      // Only a direct chat mounts the workspace pane. Rooms use the saved preview.
      onOpenHere={state.groups?.some(group => group.id === state.selectedId) ? undefined : () => dispatch({ type: "workspacePane", action: { type: "open", scope: { botId: artifact.botId, threadId: artifact.threadId }, relativePath: artifact.relativePath, mode: "preview" } })}
      onDownload={() => { void action(() => downloadSavedArtifact(artifact)); }}
      onNativeAction={native ? (file, operation) => { void action(() => native(file, operation)); } : undefined} />;
    })}
  </div>;
}
