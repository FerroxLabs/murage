// WHEN THE ENGINE DIES, SAY SO.
//
// THE DEFECT THIS EXISTS FOR. On 2026-09-22 the server child crashed at
// 02:58:16Z. The window stayed open, every control still drew, and nothing
// anywhere said the engine was gone. From inside the app a dead server is
// indistinguishable from a dozen broken features: bots stop mid-turn, memory
// stops answering, tools go quiet, the browser reports itself unavailable,
// connected apps vanish, the phone cannot reconnect, and a new message reports
// that it could not be queued.
//
// The owner and his Chief of Staff spent an hour diagnosing NINE subsystems.
// There was one fault. This banner is the sentence that would have ended that
// hour in two seconds.
//
// It is deliberately not dismissible while the engine is down. A notice you
// can wave away is a notice that will be waved away, and the one thing worse
// than an app that has silently stopped working is an app that told you once.
import { useEffect, useState } from "react";
import { Loader2, CircleAlert } from "lucide-react";

import { Band } from "./ui/Band";
import { Button } from "./ui/Button";
import { t } from "@/lib/i18n";

/** What the main process reports on `server-lifecycle:state`. */
export type ServerLifecycle = {
  state: "running" | "restarting" | "failed";
  since: number | null;
  attempt: number;
  /** SE04: this computer's server.log, as the main process resolves it for this OS. */
  logPath?: string;
};

/** Subscribes while mounted. No bridge (browser, dev, companion) means no
 *  desktop server to report on, so this renders nothing at all. */
export function useServerLifecycle(): ServerLifecycle | null {
  const [lifecycle, setLifecycle] = useState<ServerLifecycle | null>(null);
  useEffect(() => {
    const subscribe = window.muragebox?.onServerLifecycle;
    if (!subscribe) return;
    return subscribe((next: ServerLifecycle) => setLifecycle(next));
  }, []);
  return lifecycle;
}

/**
 * What to say, if anything. Kept out of the component so it can be tested
 * without a bridge, a window or a render.
 *
 * "running" says NOTHING. A banner that is always there is furniture, and
 * furniture is not read.
 */
export function serverLifecycleNotice(
  lifecycle: ServerLifecycle | null,
) {
  if (!lifecycle || lifecycle.state === "running") return null;
  const restarting = lifecycle.state === "restarting";
  const title = t(restarting ? "ux.face-g6c.band.server.restart" : "ux.face-g6c.band.server.failed");
  const detail = t(restarting ? "ux.face-g6c.band.server.resume" : "ux.face-g6c.band.server.saved");
  const path = restarting ? undefined : lifecycle.logPath || "server.log";
  return { tone: restarting ? "working" : "stopped", title, detail, path, text: [title, detail, path && `${path}.`].filter(Boolean).join(" ") };
}

export function ServerLifecycleBanner({ tempUnavailable }: { tempUnavailable?: boolean }) {
  const notice = serverLifecycleNotice(useServerLifecycle());
  const [logError, setLogError] = useState(false);
  useEffect(() => setLogError(false), [notice?.path]);
  if (!notice) return tempUnavailable
    ? <Band priority="server" tone="warn" icon={CircleAlert} title={t("startup.tempUnavailable")} text={t("startup.restoreTemp")} />
    : null;
  const { title, detail, path } = notice;
  return <Band priority="server" tone={path ? "bad" : "warn"} icon={path ? CircleAlert : Loader2} spin={!path}
    title={title} text={path && logError ? `${detail} ${t("ux.face-g6c.band.server.error", { path })}` : detail}
    action={path && (window.muragebox?.openServerLog
      ? <Button title={path} onClick={() => { void window.muragebox?.openServerLog?.().catch(() => setLogError(true)); }}>{t("ux.face-g6c.band.server.open")}</Button>
      : <span>{path}</span>)} />;
}
