// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { isCloudHome } from "@/lib/cloud-workspace";
import { browserOwnerFields } from "@/lib/browser-owner-request";
/** The address of Chrome's remote-debugging switch (server/browser-open-chrome.ts CHROME_DEBUGGING_PAGE). Copied, never shown. */
const DEBUGGING_PAGE = "chrome://inspect/#remote-debugging";
/** B05 (DESIGN-BROWSER-1026 3.4 steps 3-4): Chrome's remote-debugging switch is off. Connect asks the server opener to open Chrome
 *  (it picks the switch's page itself while the switch is off; nothing but the call comes from here). The two steps then tick by
 *  themselves from Chrome's observed state (GET on the same route): the switch is on once Chrome waits for Allow or is ready, and
 *  Allow is given once it is ready. Where the open fails, the address goes to the clipboard and a paste step comes first, above the
 *  switch step (MAIN-RULING :31735); Murage cannot see the paste, so it ticks with the switch. The last step is the reviewed
 *  "Click Allow in Chrome"; the list numbers the steps. */
export function ConnectChromeSteps({ botId, button = "underline" }: { botId: string; button?: string }) {
  const route = `/api/bots/${encodeURIComponent(botId)}/browser-choice/open-chrome`;
  const [started, setStarted] = useState(false), [pending, setPending] = useState(false), [pasted, setPasted] = useState(false);
  const [error, setError] = useState(""), [readiness, setReadiness] = useState(""), [attempt, setAttempt] = useState(0);
  const switchOn = readiness === "allow_not_given" || readiness === "ready", allowed = readiness === "ready";
  useEffect(() => {
    if (!started || allowed) return;
    let alive = true, asked = false;
    // Chrome asks for Allow only when something connects to it. Once the switch is on and the bot is on My Chrome (not before
    // Accept, when the page would start the bot's own browser), ask for the page the way the Browser panel's poll does (GET
    // /api/bots/:id/browser starts the browser on the owner's Chrome), so the Allow prompt appears. A failed ask is asked again,
    // and Connect again asks afresh. A failed attach makes the server wait for the owner's Try again (browser-control.ts refresh:
    // a new attempt is a new Allow prompt), and a Connect is that Try again: the ask then sends it (POST action retry).
    // want=chrome-direct: the server starts nothing for a bot that left My Chrome since this read (ASTRA :20519), never its own browser.
    const page = `/api/bots/${encodeURIComponent(botId)}/browser?want=chrome-direct`;
    // Only a failed read is asked again; a refused Try again waits for the next Connect (never a prompt on a timer).
    const ask = async () => {
      let status: { connected?: boolean; problem?: string; selectionRevision?: number; sessionKey?: string };
      try { status = await api(page); } catch { asked = false; return; }
      if (status && !status.connected && status.problem) await api(page, { method: "POST", body: JSON.stringify({ action: "retry", ...browserOwnerFields(status) }) }).catch(() => { /* a refused Try again waits for the next Connect; the steps stay on screen */ });
    };
    const read = () => void api(route).then((result: { readiness?: string; myChrome?: boolean }) => {
      if (!alive) return;
      const next = String(result?.readiness ?? ""); setReadiness(next);
      if (next === "allow_not_given" && result?.myChrome === true && !asked) { asked = true; void ask(); }
    }).catch(() => { /* a background read, asked again by the timer below */ });
    read(); const timer = setInterval(read, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [started, allowed, route, botId, attempt]);
  const connect = async () => {
    setPending(true); setError("");
    try { await api(route, { method: "POST", body: "{}" }); setPasted(false); }
    catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      if (isCloudHome()) return setPending(false); // its route opens no Chrome, so no step follows
      setPasted(await navigator.clipboard.writeText(DEBUGGING_PAGE).then(() => true, () => false));
    }
    finally { setPending(false); setStarted(true); setAttempt(n => n + 1); }
  };
  const step = (key: string, done: boolean, text: string) => <li data-step={key} data-done={done ? "true" : "false"} >
    {done && <><Check size={12} aria-hidden="true" /><span className="sr-only">{t("projects.state.done")}</span></>}{text}</li>;
  return <>
    <button className={button} disabled={pending} onClick={() => void connect()}>{t("cloudConnect.connect")}</button>
    {started && <ol data-connect-steps className="w-full list-decimal pl-5">
      {pasted && step("paste", switchOn, t("browser.connectSteps.paste"))}
      {step("switch", switchOn, t("browser.connectSteps.switch"))}
      {step("allow", allowed, t("browser.cause.allow_not_given.action"))}
    </ol>}
    {error && <p role="alert">{error}</p>}
  </>;
}
