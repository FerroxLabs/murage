// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { api } from "@/state/store";
/** B16 (MAIN-RULING :20087): this build's store page opens in Chrome itself through the server opener (POST open-chrome
 *  {page:"store"}), never a link (= Electron openExternal, the OS default browser, which may be Safari or Firefox). Chrome not
 *  installed = the opener's one plain line. Edge and Brave keep the link: the opener only starts Chrome. */
export function ChromeStoreButton({ botId, browser, storeUrl, className, label }: { botId?: string; browser: string; storeUrl: string; className: string; label: string }) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  if (browser !== "chrome" || !botId) return <a className={className} href={storeUrl} target="_blank" rel="noopener noreferrer">{label}</a>;
  const open = async () => {
    setPending(true); setError("");
    try { await api(`/api/bots/${encodeURIComponent(botId)}/browser-choice/open-chrome`, { method: "POST", body: JSON.stringify({ page: "store" }) }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  return <><button className={className} data-action="open-store" disabled={pending} onClick={() => void open()}>{label}</button>{error && <p role="alert" className="text-danger">{error}</p>}</>;
}
