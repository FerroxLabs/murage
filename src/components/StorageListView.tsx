// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings > Storage's attachment list as markup, from its state alone, so it
// is tested without a browser (StorageList.tsx loads the state). Each row shows
// a kind icon, never a preview: rendering the list asks for no file's bytes (R1.9).
import { FileAudio, FileImage, FileQuestion, FileText, FileVideo } from "lucide-react";
import { backupWords } from "./backup-words";
import { localeCode } from "@/lib/i18n";
import { readableBytes } from "@/lib/storage-summary";
import { INDEXING_LINE, isBotPicture, PICTURE_IN_USE_LINE, REMOVE_FAILED_LINE, REMOVED_LINE, REMOVE_PENDING_LINE, TRUNCATED_LINE, type UsedIn, type FileKind, type StorageListState, type StorageOrder } from "@/lib/storage-list";

const ICONS: Record<FileKind, typeof FileImage> = { image: FileImage, document: FileText, audio: FileAudio, video: FileVideo, other: FileQuestion };
const day = (ms: number) => new Date(ms).toLocaleDateString(localeCode(), { year: "numeric", month: "short", day: "numeric" });

/** Remove on each row (1.0.4 SL-H), when this computer offers it. */
export interface StorageRemoveControls {
  /** The row whose confirm is open. */
  confirming: string | null;
  /** The row being removed now. */
  removing: string | null;
  /** How the last Remove went. */
  notice: string | null;
  onAsk: (name: string) => void;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}

/** The list as markup, from its state alone (tested without a browser). */
export function StorageListView({ state, order, onOrder, onMore, onReload, remove }: {
  state: StorageListState;
  order: StorageOrder;
  onOrder: (order: StorageOrder) => void;
  onMore: () => void;
  onReload: () => void;
  remove?: StorageRemoveControls;
}) {
  const w = backupWords();
  const label = (kind: FileKind) => kind === "other" ? w.otherFile : w[kind];
  const usage = (value: UsedIn) => value.state === "unused" ? w.draft : value.state === "unknown" ? w.unchecked
    : [value.labels.join(", "), value.more ? w.possibly : ""].join(" ").trim();
  const notices: Record<string, string> = { [INDEXING_LINE]: w.indexing, [TRUNCATED_LINE]: w.truncated,
    [PICTURE_IN_USE_LINE]: w.picture, [REMOVED_LINE]: w.removed, [REMOVE_PENDING_LINE]: w.pending, [REMOVE_FAILED_LINE]: w.failed };
  const reloadButton = (
    <button type="button" onClick={onReload} className="min-h-8 rounded-md border border-hairline/60 px-2.5 py-1 text-[12.5px] text-ink">{w.reload}</button>
  );
  return (
    <section aria-label={w.attachments} className="flex flex-col gap-2 text-[13px] [&_button]:min-h-8 [&_button]:focus-visible:outline-focus">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h4 className="text-[13px] font-medium text-ink">{w.attachments}</h4>
        <div role="group" aria-label={w.order} className="flex gap-1">
          {(["size", "newest"] as const).map(option => (
            <button key={option} type="button" aria-pressed={order === option} onClick={() => onOrder(option)}
              className={`rounded-md px-2 py-0.5 text-[12px] ${order === option ? "bg-control text-ink" : "text-ink-secondary"}`}>
              {option === "size" ? w.largest : w.newest}
            </button>
          ))}
        </div>
      </div>
      {state.phase === "loading" && <p className="text-ink-secondary">{w.loading}</p>}
      {state.phase === "unreadable" && <div className="flex flex-col gap-2"><p role="alert" className="text-warning">{w.unreadable}</p><div>{reloadButton}</div></div>}
      {state.phase === "failed" && <div className="flex flex-col gap-2"><p role="alert" className="text-warning">{state.stale ? w.stale : w.loadFailed}</p><div>{reloadButton}</div></div>}
      {remove?.notice && <p role="status" className="text-ink-secondary">{notices[remove.notice] ?? remove.notice}</p>}
      {state.phase === "ready" && (
        <>
          {state.notices.map(line => <p key={line} className="text-ink-secondary">{notices[line] ?? line}</p>)}
          {state.items.length === 0
            ? <p className="text-ink-secondary">{state.notices.some(line => line !== INDEXING_LINE) ? w.emptyFailed : w.empty}</p>
            : (
              <>
                <p className="text-ink-secondary">{w.fileCount} · {state.totals.count.toLocaleString(localeCode())}, {readableBytes(state.totals.bytes)}</p>
                <ul className="divide-y divide-hairline/50 overflow-hidden rounded-2xl bg-card">
                  {state.items.map(item => {
                    const Icon = ICONS[item.kind] ?? FileQuestion;
                    return (
                      <li key={item.name} data-storage-row className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 p-4 ${remove?.confirming===item.name?"bg-raised":""}`}>
                        <Icon aria-label={label(item.kind)} className="size-9 rounded-[10px] bg-raised p-2.5 text-ink-secondary" />
                        <div className="min-w-0">
                          <div className="break-all font-medium text-ink">{item.name} · {day(item.modifiedAt)}</div>
                          <div className="break-words text-[12px] text-ink-secondary">{item.usedIn.state === "used" && w.used + ": "}{usage(item.usedIn)}{isBotPicture(item.usedIn) && " · " + w.picture}</div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-x-3 text-right tabular-nums text-ink-secondary">
                          <div>{readableBytes(item.bytes)}</div>
                          {remove && remove.confirming !== item.name && (
                            <button type="button" data-storage-remove disabled={isBotPicture(item.usedIn) || remove.removing !== null}
                              title={isBotPicture(item.usedIn) ? w.picture : undefined} onClick={() => remove.onAsk(item.name)}
                              className="min-h-8 text-[12px] text-ink-secondary underline disabled:no-underline disabled:opacity-50">
                              {w.remove}
                            </button>
                          )}
                        </div>
                        {remove && remove.confirming === item.name && (
                          <div role="group" aria-label={w.forever} className="col-span-3 mt-2 space-y-2 text-[13px]">
                            <p className="break-all font-semibold text-ink">{item.name}</p>
                            <p className="text-ink-secondary">{usage(item.usedIn)}. {w.confirm} {w.irreversible}</p>
                            <div className="flex flex-wrap justify-end gap-2">
                              <button type="button" disabled={remove.removing !== null} onClick={remove.onCancel} className="min-h-8 rounded-lg bg-control px-3 text-ink">{w.keep}</button>
                              <button type="button" data-storage-remove-confirm disabled={remove.removing !== null} onClick={() => remove.onConfirm(item.name)}
                                className="min-h-8 rounded-lg border border-danger/60 px-3 text-danger">{remove.removing === item.name ? w.removing : w.forever}</button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {state.nextCursor && (
                  <div>
                    <button type="button" disabled={state.loadingMore} onClick={onMore} className="min-h-8 rounded-md border border-hairline/60 px-2.5 py-1 text-[12.5px] text-ink">
                      {state.loadingMore ? w.loading : w.moreFiles}
                    </button>
                  </div>
                )}
              </>
            )}
        </>
      )}
    </section>
  );
}
