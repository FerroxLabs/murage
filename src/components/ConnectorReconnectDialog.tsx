// SPDX-License-Identifier: AGPL-3.0-or-later
// An opaque notification target is resolved only through the authenticated owner route.
import "@/lib/face-g6a-words";
import { useEffect, useState } from "react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { useDesktopSurface } from "@/lib/use-surface";
import { openExternalPage } from "@/lib/open-external";
import type { ConfirmedConnectLabel } from "@/lib/connect-app";
import { ConnectLabelForm } from "./ConnectLabelForm";
import type { LoadedLayerProps } from "./LazyOverlay";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Select } from "./ui/Field";
import { Notice } from "./ui/Notice";
import { accountDisplayName, LABEL_FORM, ReconnectRuns } from "./ConnectedAppsSurfaces";

type Incident = { incidentId?: string; slug: string; label: string; accounts: Array<{ id: string; alias?: string }> };
export function ConnectorReconnectDialog({ incidentId, layerLifecycle }: { incidentId: string; layerLifecycle: LoadedLayerProps }) {
  const { dispatch, state } = useStore();
  const desktop = useDesktopSurface();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [index, setIndex] = useState(0);
  const [labeling, setLabeling] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [handedOff, setHandedOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { dismiss } = layerLifecycle;
  useEffect(() => {
    let alive = true;
    void api(`/api/connector-incidents/${encodeURIComponent(incidentId)}`).then((value: Incident) => {
      if (alive) setIncident(value);
    }).catch(() => { if (alive) dismiss(); });
    return () => { alive = false; };
  }, [incidentId, dismiss]);

  if (!incident) return null;
  const { slug, label, accounts } = incident;
  const custom = slug.startsWith("mcp-");
  const canReconnect = desktop === true || (desktop === false && !custom && incident.incidentId === incidentId);
  const account = accounts[index];
  const connect = async (alias?: ConfirmedConnectLabel) => {
    if (!canReconnect || busy) return;
    if (custom) {
      dismiss();
      dispatch({ type: "togglePlugins", open: true, surface: "mcp", reconnect: { slug } });
      return;
    }
    if (!account) return;
    if (!alias && !pendingUrl) { setLabeling(true); return; }
    setBusy(true); setProblem(null);
    try {
      let url = pendingUrl;
      if (!url && alias) {
        const answer = await api(`/api/connector-incidents/${encodeURIComponent(incidentId)}`, { method: "POST", body: JSON.stringify({ accountId: account.id, alias }) });
        url = answer.url;
        setPendingUrl(url);
      }
      if (!url) throw new Error();
      await openExternalPage(url, t("modelSignIn.error.browser"));
      if (state.routineRuns.some(run => run.status === "failed")) setHandedOff(true);
      else dismiss();
    } catch { setProblem(t("modelSignIn.error.browser")); }
    finally { setBusy(false); }
  };
  return <Dialog size={440} layerLifecycle={layerLifecycle} onClose={dismiss} title={t("connectorHealth.signIn", { connector: label })}
    actions={<>
      <Button kind="quiet" onClick={dismiss}>{t("engineSignIn.close")}</Button>
      {!handedOff && canReconnect && (custom || account) && (!labeling || pendingUrl) && <Button kind="primary" disabled={busy} onClick={() => void connect()}>{t("connectorHealth.reconnect")}</Button>}
    </>}>
    <p className="text-ink-secondary">{handedOff ? t("ux.face-g6a.apps.finish") : canReconnect ? t("ux.face-g6a.apps.reconnect", { connector: label }) : t("connectorHealth.computer")}</p>
    {handedOff && <ReconnectRuns onClose={dismiss} />}
    {!handedOff && canReconnect && labeling && account && <>
      {accounts.length > 1 && <Select label={label} value={index} disabled={busy} onChange={event => {
        setIndex(Number(event.target.value)); setPendingUrl(null); setProblem(null);
      }}>
        {accounts.map((entry, i) => <option key={entry.id} value={i}>{accountDisplayName(entry, label, i)}</option>)}
      </Select>}
      {!pendingUrl && <div className={LABEL_FORM}><ConnectLabelForm key={account.id} id={`reconnect-${account.id}`} service={label} initial={account.alias ?? ""} busy={busy}
        onConfirm={alias => void connect(alias)} onCancel={dismiss} /></div>}
    </>}
    {problem && <div role="alert"><Notice title={problem} tone="bad" /></div>}
  </Dialog>;
}
