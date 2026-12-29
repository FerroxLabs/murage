// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, CircleHelp, Folder, HardDrive, History, Paperclip } from "lucide-react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { readableBytes, type StorageReport } from "@/lib/storage-summary";
import { backupWords } from "./backup-words";
import { StorageList } from "./StorageList";

const button = "min-h-8 rounded-lg border border-hairline px-3 text-[13px] font-medium hover:bg-raised focus-visible:outline-focus";
const tile = "grid size-9 shrink-0 place-items-center rounded-[10px] bg-raised";
const row = "flex min-w-0 items-center gap-3 p-4 text-start text-[13px]";

export function StorageSettings() {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [files, setFiles] = useState(false);
  const link = useRef<HTMLButtonElement>(null), back = useRef<HTMLButtonElement>(null);
  const w = backupWords();
  const load = useCallback(() => {
    setFailed(false);
    setReport(null);
    (api("/api/storage") as Promise<StorageReport>).then(setReport).catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);
  const browse = (open: boolean) => {
    setFiles(open);
    if (!open) load();
    requestAnimationFrame(() => (open ? back : link).current?.focus());
  };
  if (files) return <div className="space-y-4">
    <button ref={back} type="button" className="flex min-h-8 items-center gap-1 text-[13px] text-ink-secondary hover:text-ink" onClick={() => browse(false)}>
      <ArrowLeft size={15} aria-hidden/>{t("settings.section.storage")}
    </button>
    <StorageList/>
  </div>;
  const unknown = report?.freeBytes == null;
  const low = report && !unknown && report.freeBytes! <= report.floorBytes;
  return <div className="space-y-5 text-ink">
    <section className={`${row} flex-wrap rounded-2xl bg-card`}>
      <span className={tile}><HardDrive aria-hidden size={19} className={failed || low || unknown ? "text-warning" : "text-success"}/></span>
      <div className="min-w-0 flex-1 basis-48" role={failed ? "alert" : "status"}>
        <h2 className="text-[17px] font-semibold">{failed ? w.diskError : !report ? w.readDisk : unknown ? t("settings.section.storage") : w.free.replace("{size}", readableBytes(report.freeBytes!))}</h2>
        {report && <p className={low || unknown ? "text-warning" : "text-ink-secondary"}>{(unknown ? w.unknownSpace : low ? w.low : w.enough).replace("{size}", readableBytes(report.floorBytes))}</p>}
      </div>
      <button type="button" className={button} data-setting-control="storage-heading" disabled={!report && !failed} onClick={load}>{w.again}</button>
    </section>
    <section>
      <h3 className="mb-2 ml-1 text-[12px] font-medium text-ink-secondary">{w.measure}</h3>
      <div className="divide-y divide-hairline/50 overflow-hidden rounded-2xl bg-card">
        <div className={row}>
          <span className={tile}><Paperclip aria-hidden size={17}/></span>
          <div className="min-w-0 flex-1">
            <p className="font-medium">{w.attachments}{report && ` · ${readableBytes(report.attachments.bytes)}`}</p>
            {report && report.attachments.inProgressBytes > 0 && <p className="text-ink-secondary">{w.uploading.replace("{size}",readableBytes(report.attachments.inProgressBytes))}</p>}
          </div>
          <button ref={link} type="button" className={button+" max-w-[40%]"} onClick={() => browse(true)}>{w.look}<ChevronRight aria-hidden size={14} className="ml-1 inline"/></button>
        </div>
        {report && <>
          <div className={row}><span className={tile}><Folder aria-hidden size={17}/></span><p className="font-medium">{w.files} · {readableBytes(report.files.bytes)}</p></div>
          {report.upgradeCopies && report.upgradeCopies.count > 0 && <div className={row}>
            <span className={tile}><History aria-hidden size={17}/></span>
            <div><p className="font-medium">{w.upgrades} · {readableBytes(report.upgradeCopies.bytes)} ({report.upgradeCopies.count})</p><p className="text-ink-secondary">{w.week}</p></div>
          </div>}
        </>}
        <div className={row}><span className={tile}><CircleHelp aria-hidden size={17}/></span><p className="text-ink-secondary">{w.noTotal}</p></div>
      </div>
    </section>
  </div>;
}
