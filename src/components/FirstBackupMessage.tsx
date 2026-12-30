import { useEffect, useState } from "react";
import { CircleCheck, DatabaseBackup } from "lucide-react";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";

export function FirstBackupMessage() {
  const { dispatch } = useStore();
  const [notice, setNotice] = useState<FirstBackupNotice>();
  const schedule = window.muragebox?.backupSchedule;
  useEffect(() => schedule?.onFirstNotice?.(setNotice), [schedule]);
  useEffect(() => {
    if (notice?.kind !== "done") return;
    const timer = window.setTimeout(() => setNotice(undefined), 15000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  if (!notice || notice.kind === "clear") return null;
  const warning = notice.kind === "warning";
  const Icon = notice.kind === "done" ? CircleCheck : DatabaseBackup;
  return <div role="status" className="fixed bottom-24 left-1/2 z-50 flex max-w-[94vw] -translate-x-1/2 items-center gap-2 rounded-xl border border-hairline bg-card p-2 text-[13px] text-ink shadow-lg">
    <Icon aria-hidden="true" size={16} className="shrink-0" />
    {notice.kind === "waiting" ? t("settings.backups.idleRestart") :
      warning ? t("settings.backups.firstWarning") : [
        t("settings.backups.firstDone", { time: notice.time }),
        notice.recovered && t("settings.backups.recovered"),
        notice.count > 0 && t(notice.count === 1 ? "settings.backups.oneSkipped" : "settings.backups.manySkipped", { count: String(notice.count) }),
      ].filter(Boolean).join(" ")}
    <button type="button" className="shrink-0 rounded-lg border border-hairline px-3 py-1.5 font-medium hover:bg-control" onClick={() => {
      if (warning) void schedule?.deferFirst?.(notice.id);
      else dispatch({ type: "toggleAppSettings", open: true, section: "backups" });
      setNotice(undefined);
    }}>{t(warning ? "settings.backups.notNow" : "settings.backups.show")}</button>
  </div>;
}
