import "@/lib/face-g6a-words";
import { useEffect, useRef, useState } from "react";
import { sentenceRoutineBot } from "./routines/NewRoutineSheet";
import { api, useStore, type Bot } from "@/state/store";
import { ArrowUp, FileText, Folder, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { Button, IconButton } from "./ui/Button";
import { Card } from "./ui/Card";
import { Field, Select } from "./ui/Field";
import { PickRow } from "./ui/PickRow";
import { Lead, Row, Rows } from "./ui/Row";
import "./ui/look-more.css";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

import { LayerSurface } from "./LayerSurface";
import { useCalendarLayer, type CalendarLayerProps } from "./CalendarLayer";

type FileChoice = { relativePath: string; name: string; directory: boolean };
/** A bounded file choice inside an existing working folder. This only proposes
 * a routine; the existing conversation card owns final confirmation. */
export function RoutineWatchPicker({ bots, onClose, lifecycle }: { bots: Bot[]; onClose: () => void } & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  const dialog = useRef<HTMLDivElement>(null);
  const submitGate = useRef(false);
  const [botId, setBotId] = useState(sentenceRoutineBot(bots, state.selectedId)?.id ?? "");
  const [directory, setDirectory] = useState("");
  const [choices, setChoices] = useState<FileChoice[]>([]);
  const [selected, setSelected] = useState("");
  const [everyMinutes, setEveryMinutes] = useState(15);
  const [days, setDays] = useState(7);
  const maxChecks = Math.ceil(days * 1440 / everyMinutes);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const layer = useCalendarLayer(dialog, "routine-watch", onClose, lifecycle, "select");
  useEffect(() => {
    let active = true;
    setChoices([]); setSelected(""); setTruncated(false); setError(""); setLoading(true);
    if (!botId) { setLoading(false); return; }
    api(`/api/bots/${encodeURIComponent(botId)}/watch-files?directory=${encodeURIComponent(directory)}`)
      .then(value => { if (active) { setChoices(value.entries); setTruncated(value.truncated); } })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "This working folder is unavailable."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [botId, directory]);
  const propose = async () => {
    if (submitGate.current || !selected || maxChecks > 10_000) return;
    submitGate.current = true; setWorking(true); setError("");
    try {
      const result = await api(`/api/bots/${encodeURIComponent(botId)}/watch-proposal`, { method: "POST", body: JSON.stringify({
        relativePath: selected, everyMinutes, expiresAt: new Date(Date.now() + days * 86400000).toISOString(), maxChecks,
      }) });
      layer?.keepFocusOnClose();
      dispatch({ type: "select", id: result.botId, threadId: result.threadId });
      dispatch({ type: "focusMessage", threadId: result.threadId, messageId: result.messageId });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not prepare this watch."); }
    finally { submitGate.current = false; setWorking(false); }
  };
  const bot = bots.find(candidate => candidate.id === botId);
  const help = error === "Choose an existing working folder for this bot before creating a file watch" && bot
    ? t("ux.face-g6a.watch.noFolder", { bot: bot.name })
    : error || (!selected && !loading ? t("ux.face-g6a.watch.choose") : "");
  const limits = [
    { label: t("ux.face-g6a.watch.minutes"), value: everyMinutes, set: setEveryMinutes, min: 5, max: 1440 },
    { label: t("ux.face-g6a.watch.days"), value: days, set: setDays, min: 1, max: 365 },
  ];
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh-inset)] items-center justify-center bg-black/50 min-[520px]:p-6">
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="watch-picker-title"
        className={`${BOX_FRAME} lk-dialog max-h-full w-full max-w-[560px] max-[520px]:h-full`}>
        <BoxHead className="lk-dialog-head">
          <h2 id="watch-picker-title" className="lk-dialog-title">{t("ux.face-g6a.watch.title")}</h2>
          <IconButton icon={X} name={t("projects.dialog.close")} onClick={onClose} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <p className="text-ink-secondary">{t("ux.face-g6a.watch.intro")}</p>
          <form id="routine-watch-form" className="space-y-4" onSubmit={event => { event.preventDefault(); void propose(); }}>
            <div className="space-y-1">
              <label htmlFor="watch-bot" className="lk-meta">{t("ux.face-g6a.watch.bot")}</label>
              <Select id="watch-bot" label={t("ux.face-g6a.watch.bot")} value={botId} disabled={working} onChange={event => { setBotId(event.target.value); setDirectory(""); }}>
                {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </Select>
            </div>
            {(!error || directory || choices.length > 0) && <div className="space-y-1">
              <p id="watch-file" className="lk-meta break-all">{t("ux.face-g6a.watch.file")}{directory && ` · ${directory}`}</p>
              <Card className="p-1">
                <fieldset disabled={working} aria-labelledby="watch-file" className="min-w-0">
                  {directory && <Rows><Row lead={<Lead icon={ArrowUp} />} title={t("ux.face-g6a.watch.up")} onOpen={() => setDirectory(directory.split("/").slice(0, -1).join("/"))} /></Rows>}
                  {choices.map(choice => choice.directory
                    ? <Rows key={choice.relativePath}><Row lead={<Lead icon={Folder} />} title={choice.name + "/"} onOpen={() => setDirectory(choice.relativePath)} /></Rows>
                    : <PickRow key={choice.relativePath} lead={<Lead icon={FileText} />} title={choice.name} type="radio" name="watch-file"
                        value={choice.relativePath} checked={selected === choice.relativePath} onChange={() => setSelected(choice.relativePath)} />)}
                  {loading && <p role="status" className="lk-meta p-2">{t("ux.face-g6a.watch.loading")}</p>}
                  {!loading && !choices.length && !error && <p className="lk-meta p-2">{t("ux.face-g6a.watch.empty")}</p>}
                  {truncated && <p className="lk-meta p-2">{t("ux.face-g6a.watch.truncated")}</p>}
                </fieldset>
              </Card>
            </div>}
            <div className="grid gap-3 min-[520px]:grid-cols-2">
              {limits.map(({ label, value, set, min, max }) => <div key={label} className="flex min-w-0 flex-col justify-end gap-1">
                <label className="lk-meta" htmlFor={`watch-${max}`}>{label}</label>
                <Field id={`watch-${max}`} label={label} type="number" min={min} max={max} value={value} onChange={event => set(Number(event.target.value))} required />
              </div>)}
            </div>
            <p className="lk-meta">{t("ux.face-g6a.watch.readOnly")}</p>
            {maxChecks > 10_000 && <p role="alert" className="lk-meta">{t("routines.watchTooLong")}</p>}
            {help && <p id="watch-reason" role={error ? "alert" : "status"} className="lk-meta">{help}</p>}
          </form>
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <Button kind="quiet" onClick={onClose}>{t("projects.common.cancel")}</Button>
          <Button kind="primary" type="submit" form="routine-watch-form" aria-describedby={help ? "watch-reason" : undefined} disabled={!selected || loading || working || maxChecks > 10_000}>
            {working ? t("ux.face-g6a.watch.preparing") : t("ux.face-g6a.watch.review")}
          </Button>
        </BoxFoot>
      </div>
    </div>
  </LayerSurface>;
}
