// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from "@/lib/apps-words-pack";
import { useCopyFeedback } from "@/lib/copy-text";

export function OutlookApproval() {
  const { mark, copy } = useCopyFeedback();
  const note = t("botEmail.approvalNote");
  return <div role="status" className="space-y-1 py-2 text-[13px]">
    <p>{t("botEmail.approvalNeeded")}</p>
    <p className="select-text">{note}</p>
    <button type="button" className="lk-btn" onClick={() => void copy(note)}>
      {mark === "copied" ? t("common.copied") : t("common.copy")}
    </button>
    {mark === "failed" && <p>{t("copy.failed")}</p>}
  </div>;
}
