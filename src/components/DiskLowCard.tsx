import { ErrorCard } from "./ui/ErrorCard";
import { Button } from "./ui/Button";
import { HardDrive } from "lucide-react";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Boot tolerance D2 (docs/designs/boot-tolerance/ACCEPTANCE.md): the Inbox line for a nearly full disk. `read-only` is a start that opened read-only (the
// owner restarts after freeing space; the button is the existing relaunch action) and `refusing` is the runtime floor, which clears by itself.
import { useState } from "react";
import { isCloudHome } from "@/lib/cloud-workspace";
import { languageCode, t } from "@/lib/i18n";
import { en, type LocaleKey } from "@/locales";

export interface DiskLow { mode: "read-only" | "refusing"; since?: number }

/** A Cloud home cannot be restarted by hand: its read-only line names Fix it on the Murage Cloud page (MAIN-RULING 2026-12-06T17:52:12Z (1)). */
export const readOnlyKey = (): LocaleKey => isCloudHome() ? "ux.l2b.disk.readOnlyCloud" : "ux.l2b.disk.readOnly";

export function DiskLowCard({ diskLow }: { diskLow: DiskLow }) {
  const [restartFailed, setRestartFailed] = useState(false);
  const readOnly = diskLow.mode === "read-only";
  // MAIN-RULING 2026-12-06T19:45:16Z (2): a Cloud home has no Restart Murage (nor its quit-and-open fallback); its line says what to press instead
  const canRestart = readOnly && !isCloudHome();
  const message = t(readOnly ? readOnlyKey() : "ux.l2b.disk.refusing");
  // Partial packs already translate the original warning, including Cloud's recovery steps.
  const end = message.search(/[.।。]/);
  const title = t("ux.face-g6c.err.disk.title");
  const body = t("ux.face-g6c.err.disk.text");
  const english = languageCode() === "en";
  const restart = () => {
    const relaunch = window.muragebox?.restartForFluxKey;
    if (!relaunch) { setRestartFailed(true); return; }
    void relaunch().catch(() => setRestartFailed(true));
  };
  return <section aria-labelledby="inbox-section-disk-low" className="mt-5 first:mt-0">
    <h2 id="inbox-section-disk-low" className="mb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-secondary">{t("ux.l2b.disk.section")}</h2>
    <div role="status" data-disk-low={diskLow.mode}>
      <ErrorCard icon={HardDrive} tone="warn"
        title={english || title !== en["ux.face-g6c.err.disk.title"] || end < 0 ? title : message.slice(0, end)}
        text={canRestart && (english || body !== en["ux.face-g6c.err.disk.text"]) ? body : message.slice(end + 1).trimStart()}
        action={canRestart && <Button onClick={restart}>{t("ux.l2b.disk.restart")}</Button>}>
        {canRestart && restartFailed && <p role="alert" className="lk-meta">{t("ux.l2b.disk.restartFallback")}</p>}
      </ErrorCard>
    </div>
  </section>;
}
