import { useId, useState } from "react";
import { FileText } from "lucide-react";
import { api, markFileDisplaySave, nextFileDisplaySeq, useStore, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { landing, SetRow } from "./settings/SettingRows";
import { Select } from "./ui/Field";
import { FILE_DISPLAYS, type BotFileDisplay, type FileDisplay } from "../../shared/file-display";

export function FileDisplayChoices(props: {
  value: BotFileDisplay; onChoose: (choice: FileDisplay) => void; disabled?: boolean; perBot?: never;
} | {
  value: BotFileDisplay; onChoose: (choice: BotFileDisplay) => void; disabled?: boolean; perBot: true;
}) {
  const name = useId();
  return <fieldset disabled={props.disabled} className="min-w-0 rounded-xl bg-card p-4">
    <legend className="px-1 text-[14px] font-medium text-ink">{t("fileDisplay.title")}</legend>
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {FILE_DISPLAYS.map(choice => <label key={choice} className="flex min-w-0 cursor-pointer items-start gap-2 rounded-lg border border-hairline bg-inset p-2 text-[13px] text-ink has-[:checked]:border-accent">
        <input type="radio" name={name} aria-labelledby={`${name}-${choice}`} aria-describedby={`${name}-${choice}-description`} checked={props.value === choice} onChange={() => props.onChoose(choice)} className="mt-1 accent-accent" />
        <span className="min-w-0">
          <span aria-hidden="true" className="mb-1 flex min-h-11 w-14 flex-col rounded border border-hairline px-1.5 py-1 text-ink-secondary">
            <FileText size={13} />
            {Array.from({ length: choice === "full" ? 5 : choice === "summary" ? 2 : 0 }, (_, index) => <span key={index} className="mt-0.5 h-px bg-current" />)}
          </span>
          <span id={`${name}-${choice}`}>{t(`fileDisplay.${choice}`)}</span>
          <span id={`${name}-${choice}-description`} className="mt-1 block text-ink-secondary">{t(`fileDisplay.${choice}Description`)}</span>
        </span>
      </label>)}
    </div>
    {props.perBot && <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 text-[13px] text-ink">
      <input type="radio" name={name} checked={props.value === "follow"} onChange={() => props.onChoose("follow")} className="accent-accent" />
      {t("fileDisplay.follow")}
    </label>}
  </fieldset>;
}

export function AllBotsFileDisplay({ row = false }: { row?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const description = useId();
  const value = state.config?.features?.fileDisplay ?? "summary";
  async function choose(fileDisplay: FileDisplay) {
    const fileDisplaySeq = nextFileDisplaySeq();
    markFileDisplaySave();
    setSaving(true);
    setFailed(false);
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PATCH", body: JSON.stringify({ features: { fileDisplay } }) });
      dispatch({ type: "configStatus", config, fileDisplaySeq });
    } catch { setFailed(true); }
    finally { markFileDisplaySave(); setSaving(false); }
  }
  if (row) return <SetRow title={sw("settings.lookc.rules.files")} text={<>
    <p id={description}>{t(`fileDisplay.${value}Description`)}</p>
    <p>{t("fileDisplay.hint")}</p>
  </>} actions={
    <Select {...landing("file-display-heading")} label={sw("settings.lookc.rules.files")} aria-describedby={description} value={value}
      disabled={saving || !state.config} onChange={event => void choose(event.target.value as FileDisplay)}>
      {FILE_DISPLAYS.map(choice => <option key={choice} value={choice}>{t(`fileDisplay.${choice}`)}</option>)}
    </Select>
  }>{failed && <p role="alert" className="text-[12px] text-danger">{t("projects.autonomy.saveFailed")}</p>}</SetRow>;
  return <div data-setting-control="file-display-heading">
    <FileDisplayChoices value={value} disabled={saving || !state.config} onChoose={choose} />
    <p className="mt-2 text-[12px] text-ink-secondary">{t("fileDisplay.hint")}</p>
    {failed && <p role="alert" className="mt-2 text-[12px] text-danger">{t("projects.autonomy.saveFailed")}</p>}
  </div>;
}
