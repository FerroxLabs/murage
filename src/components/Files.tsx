import { Download, File, FileCode, FileImage, FileText, FolderOpen, MoreHorizontal } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api } from "@/state/store";
import { findTask } from "@/lib/task-window";
import { useEnsureTask } from "@/lib/use-ensure-task";
import { desktopSurfaceHeaders, ensureDesktopSurfaceSecret } from "@/lib/live-events";
import { t } from "@/lib/memory-words-pack";
import { runNativeAction } from "@/lib/native-action-error";
import { clickDownload } from "@/lib/save-file";
import { activeSavedFilters, formatFileSize, type SavedFilters, type SavedVersionResult } from "@/lib/files-view";
import type { Artifact, ArtifactKind, ArtifactPage, ArtifactPreview } from "../../shared/artifacts";
import type { WorkspaceScopeRef } from "../../shared/workspace-files";
import { ArtifactImageMedia } from "./ImageMedia";
import "./ui/page-area.css";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { trustedPreviewDocument, useSanitizerReady } from "@/lib/trusted-html";
import { RestoreVersion } from "./files/RestoreVersion";
import { WorkspaceFiles, type WorkspaceOpenInPane } from "./WorkspaceFiles";
import { SandboxedFrame } from "./SandboxedFrame";

const button = "min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const field = "min-h-10 min-w-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
export interface FilesBot { id: string; name: string; threadId: string; tasks?: { threadId: string; title: string; createdAt?: number }[]; tasksTotal?: number; extraTasks?: { threadId: string; title: string; createdAt?: number }[] }
type NativeAction = (artifact: Artifact, action: "open" | "reveal") => void | Promise<void>;
export { openFiles, type FilesOpenDetail } from "@/lib/open-files";
export function artifactNativeAction() {
  const bridge = window.muragebox as (NonNullable<Window["muragebox"]> & { artifactAction?: (id: string, action: "open" | "reveal") => Promise<void> }) | undefined;
  return typeof bridge?.artifactAction === "function" ? (artifact: Artifact, action: "open" | "reveal") => runNativeAction(() => bridge.artifactAction!(artifact.id, action), "This saved file could not be opened.") : undefined;
}
export async function downloadSavedArtifact(artifact: Artifact) {
  // Artifacts are desktop-authority-only (server/route-policy.ts, class
  // desktop): the download route answers 404 for anything
  // that cannot prove the desktop surface, which a phone cannot do on its
  // own. So this never asks native to fetch or save it — only the browser's
  // own download anchor, same as before the phone app existed.
  await ensureDesktopSurfaceSecret();
  const response = await fetch(`/api/artifacts/${artifact.id}/download`, { redirect: "error", headers: { "x-murage-surface": "desktop", ...desktopSurfaceHeaders() } });
  if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error ?? "The saved copy could not be downloaded."); }
  const url = URL.createObjectURL(await response.blob());
  try {
    clickDownload(url, artifact.filename);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

/** An untrusted page for a `sandbox=""` preview frame's srcDoc (src/lib/trusted-html.ts): sanitized, stripped of
 * anything that navigates or loads, under a no-network CSP. The iframe also has an opaque origin and no sandbox allowances. */
export function artifactPreviewHtml(content: string) {
  return trustedPreviewDocument(content);
}

export function ArtifactCard({ artifact, busy, onRestored, onPreview, onDownload, onSource, onNativeAction, onOpenHere, onDelete, inline, inlineNote, compact }: {
  artifact: Artifact; busy?: boolean; compact?: boolean;
  /** SU08: removes this saved copy (never the original in the working folder). Offered in Files. */
  onDelete?: () => void;
  /** What Preview does. Absent when the card already shows the thing
   * (INLINE1): a card with the image, player or document in it offers no
   * Preview button at all. */
  onRestored?: () => void; onPreview?: () => void; onDownload: () => void;
  onSource?: () => void; onNativeAction?: NativeAction;
  /** Open the WORKING file this saved version came from, beside the chat
   * (F4-T3). Offered only while the original is still current: the pane
   * shows the live file, not the saved bytes. */
  onOpenHere?: () => void;
  /** Content embedded in the card between its metadata and its buttons
   * (INLINE1): the image, the player or the bounded document. */
  inline?: ReactNode;
  /** One sentence under the buttons, e.g. why the inline preview is absent. */
  inlineNote?: string;
}) {
  const available = artifact.savedState === "available";
  const nameId = useId();
  const native = (action: "open" | "reveal") => {
    if (action === "open" && artifact.kind === "html" && !window.confirm("Open this HTML file outside the protected preview? It may run scripts or access the network.")) return;
    // The parent's handler owns busy, success and failure (Files.nativeAction).
    onNativeAction?.(artifact, action);
  };
  const TypeIcon = artifact.kind === "image" ? FileImage : artifact.kind === "html" ? FileCode : artifact.kind === "text" ? FileText : File;
  const openHere = artifact.sourceState === "current" && onOpenHere;
  const menuItem = "flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-[12px] text-ink hover:bg-raised disabled:opacity-50";
  return <article data-artifact-id={artifact.id} className={`rounded-xl border border-hairline/50 bg-inset ${compact ? "px-2.5 py-1.5" : "p-4"}`}>
    {compact ? <div className="flex min-w-0 items-center gap-2">
      <TypeIcon size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <h3 id={nameId} className="min-w-0 flex-1 truncate text-[13px] font-medium" title={artifact.name}>{artifact.name}</h3>
      <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary">{formatFileSize(artifact.bytes)}</span>
      <button type="button" className="rounded px-2 py-1 text-[13px] font-medium text-accent focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
        data-pane-action={openHere ? "open-here" : undefined} aria-describedby={nameId} disabled={busy || !available} onClick={openHere || onPreview}>
        {t("settings.l1.open")}
      </button>
      <details className="relative shrink-0">
        <summary aria-label={t("chatHeader.more")} aria-describedby={nameId} className="list-none cursor-pointer rounded p-1 text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"><MoreHorizontal size={16} /></summary>
        <div className="absolute right-0 top-full z-20 mt-1 min-w-max rounded-xl border border-hairline/50 bg-card p-1 shadow-xl">
          <button type="button" className={menuItem} disabled={busy || !available} onClick={onDownload}><Download size={13} />{t("workspacePane.download")}</button>
          <RestoreVersion artifact={artifact} api={api} disabled={busy} className={menuItem} onRestored={onRestored} />
          {onNativeAction && <>
            <button type="button" className={menuItem} disabled={busy || !available} onClick={() => native("open")}><FolderOpen size={13} />{t("filesWorkspace.openInApp")}</button>
            <button type="button" className={menuItem} disabled={busy || !available} onClick={() => native("reveal")}><FolderOpen size={13} />{t("filesWorkspace.showInFolder")}</button>
          </>}
        </div>
      </details>
    </div> : <>
      <p className="text-[12px] text-ink-secondary">{artifact.botName} · {artifact.kind === "other" ? "File" : artifact.kind.toUpperCase()} · {new Date(artifact.createdAt).toLocaleString()}</p>
      <h3 className="mt-2 break-words text-[15px] font-medium">{artifact.name}</h3>
      <p className="mt-1 text-[12px] text-ink-secondary">{artifact.bytes.toLocaleString()} bytes · Saved copy</p>
    </>}
    {artifact.sourceState !== "current" && <p className="mt-2 text-[12px] text-ink-secondary">{artifact.sourceState === "missing" ? "Original file is missing." : artifact.sourceState === "changed" ? "Original file has changed." : "Original location is unavailable."} The saved version is retained.</p>}
    {!available && <p role="status" className="mt-2 text-[12px] text-danger">Saved copy is unavailable. Register the original again if it is still available.</p>}
    {!artifact.sourceConversationAvailable && <p className="mt-2 text-[12px] text-ink-secondary">The source conversation is no longer available. The file remains saved.</p>}
    {inline && <div className="mt-3 min-w-0" data-artifact-inline-slot="">{inline}</div>}
    {!compact && <div className="mt-3 flex flex-wrap gap-2">
      {onPreview && artifact.kind !== "other" && <button className={button} disabled={busy || !available} onClick={onPreview}>Preview</button>}
      {onOpenHere && artifact.sourceState === "current" && <button className={button} data-pane-action="open-here" aria-label={t("workspacePane.openHereNamed", { name: artifact.relativePath })} onClick={onOpenHere}>{t("workspacePane.openHere")}</button>}
      <button className={button} disabled={busy || !available} onClick={onDownload}>Download</button>
      <RestoreVersion artifact={artifact} api={api} disabled={busy} className={button} onRestored={onRestored} />
      {onSource && artifact.sourceConversationAvailable && <button className={button} onClick={onSource}>Source conversation</button>}
      {onNativeAction && <><button className={button} disabled={busy || !available} onClick={() => native("open")}>Open in app</button><button className={button} disabled={busy || !available} onClick={() => native("reveal")}>Show in folder</button></>}
      {onDelete && <button className={`${button} text-danger`} data-artifact-action="delete" disabled={busy} onClick={() => { if (window.confirm(`Delete the saved copy of ${artifact.name}? The original in the working folder is not touched.`)) onDelete(); }}>Delete</button>}
    </div>}
    {inlineNote && <p className="mt-2 text-[12px] text-ink-secondary">{inlineNote}</p>}
    {!compact && artifact.kind === "other" && !inline && <p className="mt-2 text-[12px] text-ink-secondary">Preview is unavailable for this format. Download to review it.</p>}
  </article>;
}

/** The bot and conversation a saved file opened by id belongs to, when that
 * is not the one being browsed; null when it already is. Its preview closes
 * onto a list where it is (candidate-report-integration). Null too once the
 * person has moved on (`active` false: back to the list, or a picker
 * changed), and every bot when the file's bot is gone and cannot be picked
 * (known bots only: an empty list is one still loading). */
export function openedArtifactScope(
  artifact: Pick<Artifact, "botId" | "threadId">,
  browsed: { botId: string; threadId: string },
  { bots, active }: { bots: readonly { id: string }[]; active: boolean },
): { botId: string; threadId: string } | { everyBot: true } | null {
  if (!active || (artifact.botId === browsed.botId && artifact.threadId === browsed.threadId)) return null;
  // No bots yet means not loaded yet (a file opened at boot), not gone.
  if (bots.length && !bots.some(bot => bot.id === artifact.botId)) return { everyBot: true };
  return { botId: artifact.botId, threadId: artifact.threadId };
}

export function Files({ bots, initialQuery = "", initialBotId = "", initialThreadId = "", initialArtifactId, initialSavedEveryBot = false, onClose, onSource, onNativeAction, onRevealFolder, onOpenInPane, onShowPane }: {
  bots: FilesBot[]; initialQuery?: string; initialBotId?: string; initialThreadId?: string; initialArtifactId?: string; initialSavedEveryBot?: boolean; onClose?: () => void;
  onSource?: (artifact: Artifact) => void | Promise<void>; onNativeAction?: NativeAction;
  onRevealFolder?: (scope: WorkspaceScopeRef) => void;
  /** Open one workspace file beside the chat (F4-T3); absent in a plain browser. */
  onOpenInPane?: WorkspaceOpenInPane;
  /** Show the workspace pane for the browsed conversation without opening a file. */
  onShowPane?: (scope: WorkspaceScopeRef) => void;
}) {
  useSanitizerReady(); // markup made before the sanitizer loaded is empty: draw again when it arrives
  const [botId, setBotId] = useState(initialBotId), [threadId, setThreadId] = useState(initialThreadId);
  const [query, setQuery] = useState(initialQuery), [draft, setDraft] = useState(initialQuery), [kind, setKind] = useState<ArtifactKind | "">("");
  const [since, setSince] = useState(""), [until, setUntil] = useState("");
  // The bot/task pickers say which workspace is browsed AND, by default,
  // which conversation's saved versions are listed. "All saved files" widens
  // the saved list only; it never changes the workspace being browsed, so the
  // two halves of this surface can never disagree about where you are.
  const [savedEveryBot, setSavedEveryBot] = useState(initialSavedEveryBot);
  const [page, setPage] = useState(0), [revision, setRevision] = useState(0);
  const [result, setResult] = useState<ArtifactPage | null>(null), [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [focusedPreview, setFocusedPreview] = useState(Boolean(initialArtifactId));
  // Whether the opened file may still move the pickers when its preview
  // answers; the person's own choice wins once they make one.
  const rescopeOpened = useRef(Boolean(initialArtifactId));
  const botsRef = useRef(bots); botsRef.current = bots;
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [relativePath, setRelativePath] = useState(""), [name, setName] = useState("");
  const gate = useRef(false);
  const previewPanel = useRef<HTMLElement>(null);
  const bot = bots.find(bot => bot.id === botId), targetThread = threadId || bot?.threadId;
  // A scope is a bot plus one conversation. Without both there is no root to
  // resolve, so the workspace half says so rather than guessing a folder.
  const scope: WorkspaceScopeRef | null = bot && targetThread ? { botId: bot.id, threadId: targetThread } : null;
  useEnsureTask("bot", bot?.id, threadId || undefined);
  const taskTitle = findTask(bot, threadId)?.title;
  const taskOptions = [...(bot?.tasks ?? []), ...(bot?.extraTasks ?? []).filter(extra => !bot?.tasks?.some(task => task.threadId === extra.threadId))];
  const scopeLabel = bot ? (threadId ? `${bot.name} · ${taskTitle ?? t("filesWorkspace.currentTask")}` : bot.name) : "";
  const savedBotId = savedEveryBot ? "" : botId, savedThreadId = savedEveryBot ? "" : threadId;
  const savedFilters: SavedFilters = { botId: savedBotId, threadId: savedThreadId, kind, since, until, query };
  const filterLabels = activeSavedFilters(savedFilters, bots);
  useEffect(() => {
    if (!initialArtifactId) return;
    const controller = new AbortController();
    void api(`/api/artifacts/${encodeURIComponent(initialArtifactId)}/preview`, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      const opened = value as ArtifactPreview;
      setPreview(opened);
      const own = openedArtifactScope(opened.artifact, { botId, threadId }, { bots: botsRef.current, active: rescopeOpened.current });
      rescopeOpened.current = false;
      if (own && "everyBot" in own) setSavedEveryBot(true);
      else if (own) { setBotId(own.botId); setThreadId(own.threadId); }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "This saved file could not be opened."); });
    return () => controller.abort();
  }, [initialArtifactId]);
  useEffect(() => { if (preview) previewPanel.current?.scrollIntoView({ block: "start" }); }, [preview]);
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setError(null);
    const params = new URLSearchParams({ page: String(page), pageSize: "25", query });
    if (savedBotId) params.set("botId", savedBotId); if (savedThreadId) params.set("threadId", savedThreadId); if (kind) params.set("kind", kind);
    if (since) params.set("since", String(new Date(`${since}T00:00:00`).getTime()));
    if (until) params.set("until", String(new Date(`${until}T23:59:59.999`).getTime()));
    void api(`/api/artifacts?${params}`, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setResult(value as ArtifactPage); })
      .catch(reason => { if (!controller.signal.aborted) { setResult(null); setError(reason instanceof Error ? reason.message : "Files could not load."); } })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [savedBotId, savedThreadId, kind, since, until, query, page, revision]);
  const act = async (action: () => Promise<void>) => {
    if (gate.current) return; gate.current = true; setBusy(true); setError(null);
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : "The file action failed."); }
    finally { gate.current = false; setBusy(false); }
  };
  const download = (artifact: Artifact) => act(() => downloadSavedArtifact(artifact));
  const remove = (artifact: Artifact) => act(async () => {
    await api(`/api/artifacts/${artifact.id}`, { method: "DELETE" });
    setNotice(`Deleted the saved copy of ${artifact.name}.`); setRevision(value => value + 1);
  });
  // Open in app / Show in folder: busy while it runs, a plain line when it works, and the reason when it does not.
  const nativeAction = (artifact: Artifact, action: "open" | "reveal") => act(async () => {
    if (!onNativeAction) return;
    await onNativeAction(artifact, action);
    setNotice(action === "open" ? `Opened ${artifact.name}.` : `Showing ${artifact.name} in its folder.`);
  });
  // One Refresh reloads both halves: the saved query re-runs and the bumped
  // token makes the workspace half re-read the folder from disk.
  const refresh = () => { setNotice(null); setRevision(value => value + 1); };
  const savedFromWorkspace = (saved: SavedVersionResult) => {
    setError(null);
    setNotice(t(saved.pinnedRevision ? "filesWorkspace.saved" : "filesWorkspace.savedUnpinned", { name: saved.artifact.name }));
    setPage(0); setRevision(value => value + 1);
  };
  return <section className={`${BOX_FRAME} lk-page-pane mx-auto h-full w-full max-w-5xl bg-panel text-ink`} aria-labelledby="files-title">
    <h1 id="files-title" className="sr-only">Files</h1>
    {/* A saved version opened on its own hides the list and its controls; the way out stays. */}
    <BoxHead className="flex-wrap"><h2 className="text-[22px] font-semibold">Files</h2><div className="flex flex-wrap gap-2">{!focusedPreview && onShowPane && scope && <button className={button} data-pane-action="show" onClick={() => onShowPane(scope)}>{t("workspacePane.showPane")}</button>}{!focusedPreview && <button className={button} disabled={busy} onClick={refresh}>Refresh</button>}{onClose && <button className={button} onClick={onClose}>Close Files</button>}</div></BoxHead>
    <BoxBody>
    {focusedPreview && !preview && <div className="space-y-3"><p role="status" className="text-[13px]">{error ?? "Opening saved version…"}</p><button className={button} onClick={() => { rescopeOpened.current = false; setFocusedPreview(false); }}>{t("filesWorkspace.savedTitle")}</button></div>}
    {preview && <section ref={previewPanel} role="region" aria-label="File preview" className="mb-5 rounded-xl border border-hairline p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="break-words text-[15px] font-medium">{preview.artifact.name}</h2><div className="flex flex-wrap gap-2"><button className={button} disabled={busy} onClick={() => void download(preview.artifact)}>Download saved copy</button><RestoreVersion key={preview.artifact.id} artifact={preview.artifact} api={api} disabled={busy} className={button} onRestored={refresh} /><button className={button} onClick={() => { setPreview(null); setFocusedPreview(false); }}>Close preview</button></div></div>
      <p className="my-2 text-[12px] text-ink-secondary">{t("filesWorkspace.savedSubtitle")}</p>
      {preview.artifact.sourceState === "changed" && <p className="text-[13px] text-ink-secondary">{t("ux.face-last3.kept")}</p>}
      {preview.mode === "html" && <><p className="my-2 text-[12px] text-ink-secondary">Protected preview: scripts, external resources and app access are blocked.</p><SandboxedFrame title={`Preview ${preview.artifact.name}`} sandbox="" referrerPolicy="no-referrer" html={artifactPreviewHtml(preview.content ?? "")} className="h-[420px] w-full rounded-lg bg-white" /></>}
      {preview.mode === "text" && <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-words text-[12px]">{preview.content}</pre>}
      {preview.mode === "image" && <ArtifactImageMedia artifact={preview.artifact} content={preview.content} />}
      {preview.mode === "download" && <p className="mt-3 text-[13px] text-ink-secondary">Preview is unavailable for this format or size. Download the saved copy to review it.</p>}
    </section>}
    <div hidden={focusedPreview}>
    <p className="text-[13px] text-ink-secondary">The files in a bot's working folder, and the verified copies Murage has saved. Refresh reloads both. A path mentioned in chat is not automatically a saved file.</p>
    <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
      <label className="text-[12px]">Bot<select className={`${field} mt-1 w-full`} value={botId} onChange={event => { rescopeOpened.current = false; setBotId(event.target.value); setThreadId(""); setPage(0); setSavedEveryBot(false); setNotice(null); }}><option value="">All bots</option>{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select></label>
      <label className="text-[12px]">Task<select className={`${field} mt-1 w-full`} value={threadId} disabled={!bot} onChange={event => { rescopeOpened.current = false; setThreadId(event.target.value); setPage(0); setSavedEveryBot(false); setNotice(null); }}><option value="">All tasks</option>{taskOptions.map(task => <option key={task.threadId} value={task.threadId}>{task.title}</option>)}</select></label>
    </div>
    {notice && <p role="status" className="mt-3 text-[13px] text-ink-secondary">{notice}</p>}
    <WorkspaceFiles scope={scope} scopeLabel={scopeLabel} savedEveryBot={savedEveryBot} refreshToken={revision} renderHtml={artifactPreviewHtml} onSaved={savedFromWorkspace} onRevealFolder={onRevealFolder} onOpenInPane={onOpenInPane} />
    <section aria-labelledby="files-saved-title" className="mt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="files-saved-title" className="text-[16px] font-semibold">{t(savedEveryBot ? "filesWorkspace.allBotsSaved" : "filesWorkspace.savedTitle")}</h2>
        <span className="text-[12px] text-ink-secondary">{t("filesWorkspace.savedSubtitle")}</span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <label className="text-[12px]">Type<select className={`${field} mt-1 w-full`} value={kind} onChange={event => { setKind(event.target.value as ArtifactKind | ""); setPage(0); }}><option value="">All types</option><option value="html">HTML reports</option><option value="text">Text and data</option><option value="image">Images</option><option value="other">Other files</option></select></label>
        <label className="text-[12px]">From<input className={`${field} mt-1 w-full`} type="date" value={since} onChange={event => { setSince(event.target.value); setPage(0); }} /></label>
        <label className="text-[12px]">Until<input className={`${field} mt-1 w-full`} type="date" value={until} onChange={event => { setUntil(event.target.value); setPage(0); }} /></label>
      </div>
      <form className="mt-3 flex gap-2" role="search" onSubmit={event => { event.preventDefault(); setQuery(draft.trim()); setPage(0); }}><label htmlFor="files-search" className="sr-only">Search files</label><input id="files-search" type="search" className={`${field} flex-1`} value={draft} maxLength={200} onChange={event => setDraft(event.target.value)} placeholder="Search file names" /><button className={button} disabled={busy}>Search</button></form>
      {/* An empty saved list can never hide why it is empty: every filter
          still narrowing it is named here, next to the way out. */}
      <div data-testid="files-saved-filters" className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink-secondary">
        <p className="min-w-0 break-words">{filterLabels.length ? t("filesWorkspace.activeFilters", { filters: filterLabels.join(" · ") }) : t("filesWorkspace.noFilters")}</p>
        {filterLabels.length > 0 && <button type="button" className={button} onClick={() => { rescopeOpened.current = false; setSavedEveryBot(true); setKind(""); setSince(""); setUntil(""); setQuery(""); setDraft(""); setPage(0); setNotice(null); }}>{t("filesWorkspace.allSavedFiles")}</button>}
      </div>
      <details className="my-4 rounded-lg border border-hairline/50 p-3 text-[13px]"><summary className="cursor-pointer font-medium">Save an existing workspace file</summary><p className="mt-2 text-[12px] text-ink-secondary">For engines without automatic registration, enter the exact relative path. Murage verifies the file before saving a copy. Maximum 25 MiB per file. Files are never automatically removed; Delete on a saved file removes its saved copy.</p>
        <form className="mt-3 flex flex-col gap-2" onSubmit={event => { event.preventDefault(); void act(async () => { await api("/api/artifacts/register", { method: "POST", body: JSON.stringify({ botId, threadId: targetThread, relativePath, ...(name.trim() ? { name: name.trim() } : {}) }) }); setRelativePath(""); setName(""); setPage(0); setRevision(value => value + 1); }); }}>
          <label>Relative file path<input className={`${field} mt-1 w-full`} value={relativePath} maxLength={2048} onChange={event => setRelativePath(event.target.value)} placeholder="reports/weekly.html" /></label>
          <label>Friendly name (optional)<input className={`${field} mt-1 w-full`} value={name} maxLength={200} onChange={event => setName(event.target.value)} /></label>
          {!bot && <p className="text-[12px] text-ink-secondary">Choose a bot above to select its workspace.</p>}
          <button className={`${button} self-start`} disabled={busy || !bot || !targetThread || !relativePath}>Verify and save file</button>
        </form>
      </details>
      {error && <p role="alert" className="my-3 text-[13px] text-danger">{error}</p>}
      {busy && <p role="status" className="my-3 text-[12px] text-ink-secondary">Checking files…</p>}
      {result && !result.items.length && !busy && <p className="py-6 text-[13px] text-ink-secondary">No saved files match these filters.</p>}
      <div className="space-y-3">{result?.items.map(artifact => <ArtifactCard key={artifact.id} artifact={artifact} busy={busy} onRestored={refresh} onPreview={() => void act(async () => setPreview(await api(`/api/artifacts/${artifact.id}/preview`) as ArtifactPreview))} onDownload={() => void download(artifact)} onSource={onSource ? () => void act(async () => { await onSource(artifact); }) : undefined} onNativeAction={onNativeAction ? nativeAction : undefined} onOpenHere={onOpenInPane ? () => onOpenInPane({ botId: artifact.botId, threadId: artifact.threadId }, artifact.relativePath, "preview") : undefined} onDelete={() => void remove(artifact)} />)}</div>
      {result && <footer className="mt-4 flex items-center justify-between gap-3"><button className={button} disabled={busy || !page} onClick={() => setPage(value => value - 1)}>Previous</button><span className="text-[12px]">Page {page + 1} · {result.total} files</span><button className={button} disabled={busy || (page + 1) * result.pageSize >= result.total} onClick={() => setPage(value => value + 1)}>Next</button></footer>}
    </section>
    </div>
    </BoxBody>
  </section>;
}
