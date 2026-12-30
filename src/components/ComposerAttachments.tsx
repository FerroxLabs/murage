// Chips for what is attached to the next message, plus the window-wide
// file drop that creates them. A long paste collapses into a card of its
// first lines instead of flooding the composer; a file dropped anywhere
// on the window attaches by path.
import { DesktopImg } from "./DesktopImg";
import { useEffect, useRef, useState } from "react";
import { ClipboardPaste, File as FileIcon, Image as ImageIcon, MessageSquareText, X } from "lucide-react";
import { cn } from "@/lib/cn";
import {
  attachmentImageUrl,
  formatSize,
  noticeOffersStorage,
  pasteSummary,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { composerFileIntake } from "@/lib/composer-intake";
import { attachmentNoticeCopy, fileUploadErrorCopy } from "@/lib/attachment-upload-copy";
import { fileAttachmentFromFile } from "@/lib/composer-file-upload";
import { insideFileDropZone } from "@/lib/file-drop-zone";
import { droppedFolders, type DroppedFolder } from "@/lib/project-drop";
import { trackComposerUpload } from "@/lib/composer-uploads";
import { AttachmentPreviewDialog, previewImage, type PreviewImage } from "./AttachmentPreview";

/** Electron 32 removed File.path — only the preload can name a file. */
export function pathForFile(file: File): string {
  return window.muragebox?.getPathForFile?.(file) ?? "";
}

/** Renders pending attachments and their composer actions. */
export function ComposerAttachments({
  items,
  onAdd,
  onRemove,
  onDisplayInChatBox,
  allowImages = true,
  notice,
  onNotice,
  onManageStorage,
  onAudioFile,
  threadId,
  frozen = false,
  intake = true,
  covered = false,
  onFolders,
}: {
  items: Attachment[];
  onAdd: (attachments: Attachment[], at: number) => Promise<void>;
  onRemove: (id: string) => void;
  onDisplayInChatBox: (attachment: PasteAttachment) => void;
  allowImages?: boolean;
  notice: string | null;
  onNotice: (notice: string | null) => void;
  /** Opens Settings on the Storage page; offered when the disk is the reason. */
  onManageStorage?: () => void;
  onAudioFile?: (file: File) => void;
  threadId?: string;
  /** A send is out: the chips are read-only and a dropped file is not taken until it is settled. */
  frozen?: boolean;
  /** Chips only (Today's Tell box): no window drop handlers, so a file dropped anywhere on Today is never taken. */
  intake?: boolean;
  /** Settings lie over this composer: a drop on them is not for this chat, and is not taken. */
  covered?: boolean;
  /** A project chat: a dropped folder is added as a source where it is, and these chips name it on the draft. */
  onFolders?: (folders: DroppedFolder[]) => Promise<Attachment[]>;
}) {
  const [dragging, setDragging] = useState(false);
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const onFoldersRef = useRef(onFolders);
  onFoldersRef.current = onFolders;
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  // dragenter/dragleave fire once per element crossed, so the overlay
  // tracks depth rather than the last event it happened to see
  const depth = useRef(0);

  useEffect(() => {
    if (!intake) return;
    let active = true;
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current += 1;
      setDragging(!coveredRef.current);
    };
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    };
    // without preventDefault the window navigates to the dropped file and
    // the app is simply gone
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      // Over a region that takes the file itself (a bot's avatar), the
      // attach overlay would promise the wrong thing.
      setDragging(!coveredRef.current && !insideFileDropZone(e.target));
    };
    const onDrop = async (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      // That region's own handler already took this drop.
      if (insideFileDropZone(e.target)) return;
      if (frozenRef.current) return;
      if (coveredRef.current) return;
      const at = Date.now();
      const addFolders = onFoldersRef.current;
      const folders = addFolders ? droppedFolders(e.dataTransfer) : [];
      const files = Array.from(e.dataTransfer?.files ?? []).filter(file => !folders.some(folder => folder.path === pathForFile(file)));
      // The drop named files, but the browser handed over none it can read.
      if (!files.length && !folders.length) { onNotice(fileUploadErrorCopy("readFailed", 0)); return; }
      // Held like an upload, so an Enter meanwhile does not send the draft without the folder's chip.
      if (addFolders && folders.length) await trackComposerUpload(threadId, async () => {
        // The chip lands on this chat's draft even if the owner has left it, as a finished upload does (lib/drafts
        // appendComposerDraftAttachments): the folder was added, so that draft says so. Only the notice needs a listener.
        try { await onAdd(await addFolders(folders), at); }
        catch (cause) { if (active) onNotice(cause instanceof Error ? cause.message : String(cause)); }
      });
      // Same intake the attach button uses: a dropped file and a picked one
      // must not appear in a different order — and the same upload tracking,
      // so an Enter during the drop's upload is held rather than sending the
      // message without the dropped image (see lib/composer-uploads).
      await composerFileIntake({
        threadId,
        files,
        allowImages,
        getPath: pathForFile,
        uploadImage: file => imageAttachmentFromFile(file, threadId),
        queueAudio: onAudioFile,
        fileError: fileUploadErrorCopy,
        uploadFile: fileAttachmentFromFile,
        onAdd: items => onAdd(items, at),
        onNotice,
        stillListening: () => active,
      });
    };

    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      active = false;
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [intake, onAdd, allowImages, onNotice, onAudioFile, threadId]);

  return (
    <>
      {dragging && (
        <div className="overlay-inset fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-10">
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/90 px-8 py-6 text-[14px] font-medium text-ink shadow-2xl">
            {allowImages
              ? "Drop to attach: images are shown to the bot, other files arrive as a path"
              : "Drop to attach: the bot gets the file path, and cannot be shown an image"}
          </div>
        </div>
      )}

      {notice && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          <span className="min-w-0 flex-1">{attachmentNoticeCopy(notice)}</span>
          {onManageStorage && noticeOffersStorage(notice) && (
            <button
              type="button"
              onClick={() => { onNotice(null); onManageStorage(); }}
              className="shrink-0 rounded px-1.5 py-0.5 font-medium underline underline-offset-2"
            >
              Manage storage
            </button>
          )}
          <button
            onClick={() => onNotice(null)}
            aria-label="Dismiss"
            className="shrink-0 rounded p-0.5"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {items.length > 0 && (
        <div data-composer-attachments className="mb-2 flex flex-wrap gap-2">
          {items.map((a) =>
            a.kind === "paste" ? (
              <Chip
                key={a.id}
                label="PASTED"
                title={a.text.slice(0, 4000)}
                onRemove={() => onRemove(a.id)}
                locked={frozen}
              >
                <div className="relative h-[76px] overflow-hidden">
                  <pre className="whitespace-pre-wrap break-words font-mono text-[10.5px] leading-[1.45] text-ink-secondary">
                    {a.name && <b className="block truncate">{a.name}</b>}{a.text.slice(0, 400)}
                  </pre>
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-b from-transparent to-raised" />
                </div>
                <div className="mt-1 text-[10.5px] text-ink-secondary/70">{pasteSummary(a)}</div>
                <button
                  type="button"
                  onClick={() => onDisplayInChatBox(a)}
                  disabled={frozen}
                  className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-accent/25 bg-accent/5 px-2 py-1.5 text-[10.5px] font-medium text-accent-text transition-colors hover:border-accent/50 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
                  aria-label="Display pasted text in chat box"
                  title="Display in chat box"
                >
                  <MessageSquareText size={12} aria-hidden="true" />
                  <span>Display in chat box</span>
                </button>
              </Chip>
            ) : a.kind === "image" ? (
              <Chip key={a.id} label="IMAGE" title={a.name} onRemove={() => onRemove(a.id)}
                locked={frozen}>
                <button
                  type="button"
                  onClick={() => setPreview(previewImage(a.path))}
                  className="flex h-[76px] w-full items-center justify-center overflow-hidden rounded-lg bg-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                  aria-label={`Preview ${a.name}`}
                >
                  <DesktopImg
                    src={attachmentImageUrl(a.path)}
                    alt={a.name}
                    loading="lazy"
                    className="max-h-[76px] max-w-full object-contain"
                  />
                </button>
                <div className="mt-1 truncate text-[10.5px] text-ink-secondary/70">{a.size > 0 ? formatSize(a.size) : ""}</div>
              </Chip>
            ) : (
              <Chip key={a.id} label="FILE" title={a.path} onRemove={() => onRemove(a.id)}
                locked={frozen}>
                <div className="flex h-[76px] items-center gap-2">
                  <FileIcon size={16} className="shrink-0 text-ink-secondary" />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] text-ink">{a.name}</div>
                    <div className="text-[10.5px] text-ink-secondary/70">{a.size > 0 ? formatSize(a.size) : ""}</div>
                  </div>
                </div>
              </Chip>
            ),
          )}
        </div>
      )}
      {preview && <AttachmentPreviewDialog image={preview} onClose={() => setPreview(null)} />}
    </>
  );
}

function Chip({
  children,
  label,
  title,
  onRemove,
  locked = false,
}: {
  children: React.ReactNode;
  label: "PASTED" | "FILE" | "IMAGE";
  title: string;
  onRemove: () => void;
  locked?: boolean;
}) {
  const Icon = label === "PASTED" ? ClipboardPaste : label === "IMAGE" ? ImageIcon : FileIcon;
  return (
    <div
      title={title}
      className={cn(
        "group relative w-[172px] rounded-xl border border-hairline/40 bg-raised px-2.5 py-2",
        "transition-colors hover:border-hairline",
      )}
    >
      {children}
      <div className="mt-1 flex items-center gap-1">
        <Icon size={11} className="text-ink-secondary/70" />
        <span className="rounded border border-hairline/60 px-1 py-px text-[9.5px] font-medium tracking-wide text-ink-secondary">
          {label}
        </span>
      </div>
      {/* hover reveals it, but so must focus: `hidden` would take the only
          way to drop a chip out of reach of the keyboard */}
      <button
        onClick={onRemove}
        disabled={locked}
        aria-label={`Remove ${label === "PASTED" ? "pasted text" : "file"}`}
        className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-hairline/60 bg-panel text-ink-secondary opacity-0 transition-opacity hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
      >
        <X size={11} />
      </button>
    </div>
  );
}
