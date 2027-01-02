// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What one step was asked and what came back (1.0.28, spec/STEPS.md "The row detail" and "Raw"). Read from the server when the row
// opens, never before and never kept here: a Forget takes it from every open row too, and once the server has let it go the click says so.
import { useEffect, useState, type ReactNode } from "react";
import { Copy } from "lucide-react";
import { api, type Message } from "@/state/store";
import { useCopyFeedback } from "@/lib/copy-text";
import { onForgetStamp } from "@/lib/forget-stamp";
import { formatClock } from "@/lib/clock-format";
import { t } from "@/lib/face-last1-words";
import { cn } from "@/lib/cn";
import { labelText, statusesOf, type StepsCopy } from "@/lib/step-words";
import { formatElapsed } from "@/lib/working-time";
import type { StepDetail as Detail, StepLabel, StepText } from "../../shared/step-detail";

const CLIP_LINES = 5, CLIP_CHARS = 600;
/** The kept lines, with one line in the place of those that were not. */
const whole = (copy: StepsCopy, value: StepText) => (value.left === undefined ? value.text : [value.text, copy("steps.detail.left", { n: value.left }), value.tail].filter((part) => part !== undefined).join("\n"));
/** The call as JSON, then the result as it was written. */
function raw(copy: StepsCopy, detail: Detail): string {
  const call = JSON.stringify({ ...(detail.tool ? { tool: detail.tool } : {}), request: Object.fromEntries(detail.request.map(({ label, value }) => [label, whole(copy, value)])) }, null, 2);
  return detail.result ? `${call}\n\n${whole(copy, detail.result)}` : call;
}

export function StepDetail({ copy, threadId, message, label }: { copy: StepsCopy; threadId: string; message: Message; label?: StepLabel }) {
  const pending = !message.tool?.kept;
  const [state, setState] = useState<Detail | "gone" | "failed">();
  const [attempt, setAttempt] = useState(0);
  const [showRaw, setShowRaw] = useState(false);
  useEffect(() => {
    if (pending) return;
    let last = 0;
    const read = () => {
      const mine = ++last;
      setState(undefined);
      api(`/api/threads/${threadId}/steps/${message.id}/detail`).then((detail: Detail) => { if (mine === last) setState(detail); },
        (error: { status?: number }) => { if (mine === last) setState(error?.status === 404 ? "gone" : "failed"); });
    };
    read();
    // a new Forget stamp or another run of the server (also the first this page learns): what is shown goes at once, its Raw and Copy with
    // it; the server says whether the detail is still there, and an answer that was still on its way counts no more
    const off = onForgetStamp(read);
    return () => { last = -1; off(); };
  }, [threadId, message.id, attempt, pending]);
  // when the step ended is on the row only when its engine's build wrote it (shared/step-facts.ts)
  const ended = (message.tool as { step?: { endedAt?: number } } | undefined)?.step?.endedAt;
  const took = ended === undefined ? 0 : ended - message.at;
  const detail = typeof state === "object" ? state : undefined;
  const when = <span>{formatClock(message.at)}{took >= 1_000 && ` · ${formatElapsed(took)}`}</span>;
  const cleared = label?.action === "cleared";
  const claim = detail?.purpose ?? (label?.action === "purpose" ? label.text : undefined);
  const command = detail?.request.find(field => field.label === "command");
  const named = !cleared && (claim || (label && (command || pending) && labelText(copy, label, "do")));
  const status = statusesOf([message], { live: pending, waiting: false })[0];
  const failed = status === "failed";
  const end = (named || cleared) && took >= 1_000 && (failed || status === "done")
    ? <span className={failed ? "text-danger" : undefined}>{copy(failed ? "steps.label.error" : "steps.label.finished", { time: formatElapsed(took) })}</span> : when;
  const fields = detail?.request.filter(field => !named || field !== command) ?? [];
  return (
    <div className={cn("steps-detail", (named || cleared) && "steps-named")} role="region" aria-label={copy("steps.detail")} aria-busy={!pending && state === undefined} data-testid="step-detail">
      {named && (pending || detail) && <>
        <h4>{copy(claim ? "steps.label.why" : "steps.label.what")} <small>{copy(claim ? "steps.label.who" : "steps.label.source")}</small></h4>
        <p>{named}</p>
      </>}
      {cleared && <p>{copy("steps.label.clearedBody")}</p>}
      {detail ? (
        <>
          {named && command && <>
            <h4>{copy("steps.label.commandTitle")}{!showRaw && command.commandString && command.value.left === undefined && <CopyButton text={command.value.text} />}</h4>
            <Text copy={copy} text={whole(copy, command.value)} mono />
          </>}
          {fields.length > 0 && <section><h4>{copy("steps.detail.request")}</h4>
            <dl>{fields.map(({ label, value }) => <div key={label}><dt>{copy(`steps.detail.${label}`)}</dt><dd><Text copy={copy} text={whole(copy, value)} mono={label === "command" || label === "change"} /></dd></div>)}</dl>
          </section>}
          {(detail.result || detail.tooLong) && <section><h4>{copy(named ? "steps.label.result" : "steps.detail.result")}</h4>
            {detail.result ? <Text copy={copy} text={whole(copy, detail.result)} mono={detail.kind === "command"} /> : <p>{copy("steps.detail.tooLong")}</p>}
          </section>}
          <div className="steps-foot">
            {end}
            <button type="button" aria-expanded={showRaw} onClick={() => setShowRaw(!showRaw)}>{copy(showRaw ? "steps.detail.hideRaw" : "steps.detail.raw")}</button>
          </div>
          {showRaw && <Raw copy={copy} text={raw(copy, detail)} />}
        </>
      ) : state !== undefined && <>
        <p role="status" className={cleared ? "sr-only" : undefined}>{state === "gone" ? copy("steps.detail.gone") : t("ux.face-last1.stepFailed")}</p>
        <div className="steps-foot">{end}
          {state === "failed" && <button type="button" onClick={() => setAttempt(n => n + 1)}>{t("ux.face-g2.new.retry")}</button>}
        </div>
      </>}
    </div>
  );
}

/** Long text shows its first lines and one button for the rest. */
function Text({ copy, text, mono }: { copy: StepsCopy; text: string; mono: boolean }): ReactNode {
  const [all, setAll] = useState(false);
  const lines = text.split("\n").length, long = lines > CLIP_LINES || text.length > CLIP_CHARS;
  return (
    <>
      <div className={cn("steps-text", mono && "steps-mono", long && !all && "steps-clip")}>{text}</div>
      {long && !all && <button type="button" className="steps-all" onClick={() => setAll(true)}>{lines > CLIP_LINES ? copy("steps.detail.all", { n: lines }) : copy("steps.detail.more")}</button>}
    </>
  );
}

function CopyButton({ text }: { text: string }) {
  const { mark, copy: take } = useCopyFeedback();
  return <button type="button" onClick={() => void take(text)}><Copy size={13} aria-hidden="true" /><span aria-live="polite">{mark === "copied" ? t("copy.copied") : mark === "failed" ? t("copy.failed") : t("common.copy")}</span></button>;
}

function Raw({ copy, text }: { copy: StepsCopy; text: string }) {
  return (
    <div className="steps-raw" data-testid="step-raw">
      <header>{copy("steps.detail.raw")}
        <CopyButton text={text} />
      </header>
      <pre tabIndex={0}>{text}</pre>
    </div>
  );
}
