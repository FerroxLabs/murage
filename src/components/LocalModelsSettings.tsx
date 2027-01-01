import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { SettingsChat, useFrameDraft } from "@/lib/settings-drafts";
import { orderModels } from "../../shared/model-order";
// Settings → Models → Local models (0.1.52 LM2, spec V1–V3 and A1–A3).
//
// The section is ALWAYS rendered. Before this, the local-model feature was
// invisible whenever nothing happened to answer on a fixed loopback port, so
// the only way to learn it existed was to already have a server running on the
// exact port Murage guessed. Now the empty state says which addresses were
// checked and offers the one action that fixes it.
//
// Every state here has exactly one primary action and a plain-language outcome;
// the seven probe checks live behind a disclosure. See src/lib/local-models-view.ts
// for the copy and the state → action mapping, which is where the tests hold it.
import { useCallback, useContext, useEffect, useRef, useState, useMemo } from "react";
import { AlertTriangle, CheckCircle2, Plus, RefreshCw } from "lucide-react";

import { newSettingsPages } from "@/lib/settings-new-pages";
import { api, useStoreActionsIfAny } from "@/state/store";
import { BOX_SAVE_ROW } from "./ui/BoxShell";
import { copyTextOrThrow } from "@/lib/copy-text";
import {
  LOCAL_SERVER_KIND_LABELS,
  LOCAL_SERVER_KINDS,
  LOCAL_MODELS_ROUTES,
  OLLAMA_CLOUD_COPY_REFUSAL,
  sameLocalServerHost,
  type LocalModelsListResponse,
  type LocalModelView,
  type LocalServerKind,
  type LocalServerView,
  type LocalToolTestResponse,
  type OllamaContextCopyResult,
  type RemoveLocalServerResponse,
} from "../../shared/local-models";
import {
  checkLine,
  contextLine,
  LOCAL_MODELS_CHANGED_EVENT,
  LOCAL_MODELS_ENGINES,
  LOCAL_MODELS_FOOTER,
  enginesLine,
  LOCAL_MODELS_INTRO,
  LOCAL_MODELS_TITLE,
  lookedLine,
  nextActionFor,
  OLLAMA_CLOUD_LINE,
  OPEN_LOCAL_MODELS_EVENT,
  OPEN_MODEL_PICKER_EVENT,
  serverStatusLine,
  surfacesLine,
  testOutcomeLine,
  type LocalModelAction,
} from "@/lib/local-models-view";

const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const button = `min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`;
const primary = `min-h-11 rounded-lg bg-accent px-3 text-[12px] font-medium text-white disabled:opacity-50 ${focus}`;
const input = `min-h-11 min-w-0 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink ${focus}`;

/** The server-side error body, or a sentence a person can act on. */
function failureMessage(cause: unknown, action: string): string {
  const body = (cause as { body?: { error?: unknown } } | undefined)?.body;
  if (body && typeof body.error === "string" && body.error) return body.error;
  const message = cause instanceof Error ? cause.message : "";
  if (/\b40[34]\b/.test(message)) return `${LOCAL_MODELS_TITLE} settings are only available in the desktop app.`;
  return `Could not ${action}. Check the server and try again.`;
}

function AddServerForm({ onAdded, onCancel }: { onAdded: (server: LocalServerView) => void; onCancel: () => void }) {
  const address = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<LocalServerKind | "auto">("auto");
  const [apiKey, setApiKey] = useState("");
  useFrameDraft(() => Boolean(name || address.current?.value || kind !== "auto" || apiKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { address.current?.focus(); }, []);
  const submit = async () => {
    if (busy) return;
    const typed = address.current?.value.trim() ?? "";
    if (!typed) { setError("Enter the address the server answers on."); return; }
    setBusy(true); setError("");
    try {
      const result: { server: LocalServerView } = await api(LOCAL_MODELS_ROUTES.servers, {
        method: "POST",
        body: JSON.stringify({ address: typed, kind, ...(name.trim() ? { name: name.trim() } : {}), ...(apiKey ? { apiKey } : {}) }),
      });
      setApiKey("");
      onAdded(result.server);
    } catch (cause) {
      setError(failureMessage(cause, "add this server"));
    } finally { setBusy(false); }
  };
  return <form className="mt-3 space-y-3 rounded-lg border border-hairline/40 bg-inset/40 p-3" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <label className="block text-[13px]">Address
      <input ref={address} onChange={() => setApiKey("")} aria-label="Server address" defaultValue="" maxLength={2048} autoComplete="off" spellCheck={false} disabled={busy}
        placeholder="192.168.1.20:8080" className={`${input} mt-1.5`} />
    </label>
    <p className="text-[11px] leading-relaxed text-ink-secondary">This computer, your home network or your tailnet can use a plain address. Anything else has to be https.</p>
    <label className="block text-[13px]">Name <span className="text-ink-secondary">(optional)</span>
      <input aria-label="Server name (optional)" value={name} onChange={event => setName(event.target.value)} maxLength={60} disabled={busy}
        placeholder="For example: fixture-server" className={`${input} mt-1.5`} />
    </label>
    <label className="block text-[13px]">Server type
      <select aria-label="Server type" value={kind} onChange={event => setKind(event.target.value as LocalServerKind | "auto")} disabled={busy} className={`${input} mt-1.5`}>
        <option value="auto">Detect automatically</option>
        {LOCAL_SERVER_KINDS.map(entry => <option key={entry} value={entry}>{LOCAL_SERVER_KIND_LABELS[entry]}</option>)}
      </select>
    </label>
    <label className="block text-[13px]">API key <span className="text-ink-secondary">(only if your server needs one)</span>
      <input type="password" aria-label="Server API key (optional)" value={apiKey} onChange={event => setApiKey(event.target.value)} maxLength={512} autoComplete="off" spellCheck={false} disabled={busy}
        placeholder="Leave empty for a server with no key" className={`${input} mt-1.5`} />
    </label>
    <p className="text-[11px] leading-relaxed text-ink-secondary">The key is stored on this computer and is only ever sent to this address.</p>
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" disabled={busy} className={primary}>{busy ? "Adding…" : "Add server"}</button>
      <button type="button" disabled={busy} onClick={onCancel} className={button}>Cancel</button>
    </div>
  </form>;
}

function EditServerForm({ server: initial, onSaved, onCancel }: { server: LocalServerView; onSaved: (server: LocalServerView) => void; onCancel: () => void }) {
  const [server, setServer] = useState(initial);
  const [name, setName] = useState(server.name);
  const [address, setAddress] = useState(server.address);
  const [kind, setKind] = useState<LocalServerKind>(server.kind);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  useFrameDraft(name !== server.name || address !== server.address || kind !== server.kind || clearKey || Boolean(apiKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A saved key belongs to the host it was given for: for another host the field is empty and asks for one again.
  const hasKey = server.hasKey && sameLocalServerHost(address, server.address);
  const moveTo = (next: string) => {
    if (!sameLocalServerHost(next, address)) { setApiKey(""); setClearKey(false); }
    setAddress(next);
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const moved = address.trim() !== server.address;
      const keyEdit = clearKey || apiKey;
      const result: { server: LocalServerView } = await api(LOCAL_MODELS_ROUTES.server(server.id), {
        method: "PATCH",
        body: JSON.stringify({ ...(name.trim() !== server.name ? { name: name.trim() } : {}), ...(moved || keyEdit ? { address: address.trim() } : {}),
          ...(moved && keyEdit ? { expectedAddress: server.address } : {}), ...(kind !== server.kind ? { kind } : {}),
          ...(clearKey ? { apiKey: null } : apiKey ? { apiKey } : {}) }),
      });
      setApiKey("");
      onSaved(result.server);
    } catch (cause) {
      const body = (cause as { body?: { code: string; address: string; hasKey: boolean } })?.body;
      if (body?.code === "address-changed") {
        setServer({ ...server, address: body.address, hasKey: body.hasKey });
        setAddress(body.address); setApiKey(""); setClearKey(false);
      }
      setError(failureMessage(cause, "save this server"));
    } finally { setBusy(false); }
  };
  return <form className="mt-3 space-y-3 rounded-lg border border-hairline/40 bg-inset/40 p-3" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {server.editable && <>
      <label className="block text-[13px]">Name<input aria-label={`Name for ${server.label}`} value={name} onChange={event => setName(event.target.value)} maxLength={60} disabled={busy} className={`${input} mt-1.5`} /></label>
      <label className="block text-[13px]">Address<input aria-label={`Address for ${server.label}`} value={address} onChange={event => moveTo(event.target.value)} maxLength={2048} autoComplete="off" spellCheck={false} disabled={busy} className={`${input} mt-1.5`} /></label>
      <label className="block text-[13px]">Server type
        <select aria-label={`Server type for ${server.label}`} value={kind} onChange={event => setKind(event.target.value as LocalServerKind)} disabled={busy} className={`${input} mt-1.5`}>
          {LOCAL_SERVER_KINDS.map(entry => <option key={entry} value={entry}>{LOCAL_SERVER_KIND_LABELS[entry]}</option>)}
        </select>
      </label>
    </>}
    <label className="block text-[13px]">{!server.editable ? t("searchSettings.apiKey", { provider: server.label }) : <>{hasKey ? "Replace the API key" : "API key"} <span className="text-ink-secondary">(optional)</span></>}
      <input type="password" required={!server.editable} aria-label={server.editable ? `API key for ${server.label}` : undefined} value={apiKey} onChange={event => { setApiKey(event.target.value); setClearKey(false); }} maxLength={512} autoComplete="off" spellCheck={false} disabled={busy || clearKey}
        placeholder={!server.editable ? undefined : hasKey ? "A key is saved · paste a replacement" : "Leave empty for a server with no key"} className={`${input} mt-1.5`} />
    </label>
    {hasKey && <label className="flex min-h-11 items-center gap-2 text-[12px]"><input type="checkbox" aria-label={`Remove the saved key for ${server.label}`} checked={clearKey} disabled={busy} onChange={event => setClearKey(event.target.checked)} className={`size-4 accent-accent ${focus}`} />Remove the saved key</label>}
    {server.editable && <p className="text-[11px] leading-relaxed text-ink-secondary">Changing the address or the key removes the engine entries Murage wrote for this server. The next turn writes fresh ones.</p>}
    <div className={`${BOX_SAVE_ROW} -mx-1 bg-inset px-1`}>
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primary}>{busy ? t("searchSettings.saving") : server.editable ? "Save changes" : t("searchSettings.save")}</button>
        <button type="button" disabled={busy} onClick={onCancel} className={button}>{t("projects.common.cancel")}</button>
      </div>
    </div>
  </form>;
}

function ModelCard({ server, model, label = model.model, onTested, onRefresh }: {
  server: LocalServerView;
  model: LocalModelView;
  label?: string;
  onTested: (serverId: string, model: string, result: LocalToolTestResponse) => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const returnToChat = useContext(SettingsChat);
  const action: LocalModelAction = nextActionFor(server, model);
  const test = model.test;
  const run = async () => {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      if (action.kind === "test") {
        const result: LocalToolTestResponse = await api(LOCAL_MODELS_ROUTES.test(server.id), { method: "POST", body: JSON.stringify({ model: model.model }) });
        onTested(server.id, model.model, result);
        return;
      }
      // "Check again" always asks the address / model list again (its help text
      // says so) — never the seven-check tool test, whatever the last test was.
      if (action.kind === "retest") { onRefresh(); return; }
      if (action.kind === "use") {
        returnToChat?.(() => window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT, { detail: { model: model.model } })));
        return;
      }
      if (action.kind === "copy-flag" && action.value) {
        await copyTextOrThrow(action.value);
        setNotice(`Copied: ${action.value}`);
        return;
      }
      if (action.kind === "ollama-context-copy") {
        let result: OllamaContextCopyResult;
        try {
          result = await api(LOCAL_MODELS_ROUTES.ollamaContextCopy(server.id), { method: "POST", body: JSON.stringify({ model: model.model }) });
        } catch (cause) {
          // M10 R4: the server found a cloud model. Say why, and refresh so the
          // stale card loses the copy offer.
          if ((cause as { body?: { code?: unknown } } | undefined)?.body?.code !== "cloud-model") throw cause;
          setError(failureMessage(cause, "make the copy"));
          onRefresh();
          return;
        }
        if (result.status === "refused") setNotice(OLLAMA_CLOUD_COPY_REFUSAL);
        else if (result.status === "created") setNotice(`Created ${result.model} with a ${Math.round(result.numCtx / 1024)}K context. Test it to confirm.`);
        else setError(`${sw("settings.localModels.manualCopy")}\n${result.modelfile}\n${result.command}`);
        onRefresh();
        return;
      }
      if (action.kind === "pick-other-model") {
        setNotice("Pick another model on this server above and test it.");
      }
    } catch (cause) {
      setError(failureMessage(cause, "run this action"));
    } finally { setBusy(false); }
  };
  return <div data-local-model-id={model.id} className="border-t border-hairline/30 py-3">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <p className="min-w-0 break-all text-[13px] text-ink">{label}</p>
      {model.loaded && <span className="text-[11px] text-ink-secondary">In memory now</span>}
    </div>
    {model.cloud && <p className="mt-1 text-[11px] text-ink-secondary">{OLLAMA_CLOUD_LINE}</p>}
    <p className="mt-1 text-[11px] text-ink-secondary">{contextLine(model)}</p>
    {enginesLine(model) && <p className="mt-1 text-[11px] text-ink-secondary">{enginesLine(model)}</p>}
    {test && <p className={`mt-1 flex items-start gap-1 text-[12px] ${test.outcome === "tools-work" ? "text-success" : test.outcome === "tools-partial" ? "text-warning" : "text-danger"}`}>
      {test.outcome === "tools-work" ? <CheckCircle2 size={13} className="mt-[2px] shrink-0" /> : <AlertTriangle size={13} className="mt-[2px] shrink-0" />}
      <span>{testOutcomeLine(test)}</span>
    </p>}
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" disabled={busy} onClick={() => void run()} className={primary}>{busy ? "Working…" : action.label}</button>
      {test && <button type="button" disabled={busy} onClick={() => { setBusy(true); setError(""); setNotice(""); api(LOCAL_MODELS_ROUTES.test(server.id), { method: "POST", body: JSON.stringify({ model: model.model }) }).then((result: LocalToolTestResponse) => onTested(server.id, model.model, result)).catch((cause: unknown) => setError(failureMessage(cause, "test this model"))).finally(() => setBusy(false)); }} className={button}>Test again</button>}
    </div>
    {!(action.kind === "test" && server.kind !== "ollama" && newSettingsPages(true)) &&
      <p className="mt-1 text-[11px] leading-relaxed text-ink-secondary">{action.help}</p>}
    {notice && <p role="status" className="mt-1 text-[12px] text-success">{notice}</p>}
    {error && <p role="alert" className="mt-1 whitespace-pre-wrap break-words text-[12px] text-danger">{error}</p>}
    {test && <div className="mt-2"><p className={`py-2 text-[12px] text-ink-secondary`}>What the test checked</p>
      <div className="space-y-1 pb-2">
        <p className="text-[11px] text-ink-secondary">{surfacesLine(test)}</p>
        {test.checks.map(check => <p key={check.name} className="break-words text-[11px] text-ink-secondary">{checkLine(check)}</p>)}
        <p className="text-[11px] text-ink-secondary">Tested {new Date(test.testedAt).toLocaleString()} · {Math.round(test.durationMs / 100) / 10}s</p>
      </div>
    </div>}
  </div>;
}

export function ServerCard({ server, now, onChanged, onTested }: {
  server: LocalServerView;
  now: number;
  onChanged: () => void;
  onTested: (serverId: string, model: string, result: LocalToolTestResponse) => void;
}) {
  const [editing, setEditing] = useState(false);
  const actions = useStoreActionsIfAny();
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [cleanup, setCleanup] = useState<string>("");
  const orderedModels = useMemo(() => orderModels(server.models.map(model => ({ ...model, label: model.model }))), [server.models]);
  const remove = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result: RemoveLocalServerResponse = await api(LOCAL_MODELS_ROUTES.server(server.id), { method: "DELETE" });
      actions?.dispatch({ type: "localServerRemoved", id: server.id });
      const refused = result.cleanup.filter(entry => entry.status === "refused");
      setCleanup(refused.length ? `Removed. ${refused.length} engine configuration${refused.length === 1 ? "" : "s"} could not be cleaned up and were left untouched.` : "");
      setRemoving(false);
      onChanged();
    } catch (cause) {
      setError(failureMessage(cause, "remove this server"));
    } finally { setBusy(false); }
  };
  return <section aria-label={`${server.label} local model server`} className="min-w-0 rounded-xl border border-hairline/40 p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <h4 className="break-words text-[14px] font-medium text-ink">{server.label}</h4>
        <p className="break-all text-[11px] text-ink-secondary">{server.address}</p>
      </div>
      <span className={`shrink-0 text-[12px] ${server.status === "running" ? "text-success" : "text-warning"}`}>{server.status === "running" ? "Running" : "Not answering"}</span>
    </div>
    <p className="mt-1 text-[12px] text-ink-secondary">{serverStatusLine(server, now)}{server.source === "added" ? " · added by you" : " · found automatically"}{server.hasKey ? " · key saved" : ""}</p>
    {server.status !== "running" && <p className="mt-2 text-[12px] text-ink-secondary">Nothing answered at this address. Start the server, then check again.</p>}
    {server.status === "running" && server.models.length === 0 && <p className="mt-2 text-[12px] text-ink-secondary">This server answered but listed no model Murage can address. Load a model on it, then check again.</p>}
    {orderedModels.map(model => <ModelCard key={model.id} server={server} model={model} label={model.label} onTested={onTested} onRefresh={onChanged} />)}
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={onChanged} className={button}>Check again</button>
      {!server.editable && <button type="button" disabled={busy} onClick={() => setEditing(value => !value)} aria-expanded={editing} className={button}>{t("settings.l4.addKey.title")}</button>}
      {server.editable && <>
        <button type="button" disabled={busy} onClick={() => { setEditing(value => !value); setRemoving(false); }} aria-expanded={editing} className={button}>Edit {server.name}</button>
        <button type="button" disabled={busy} onClick={() => { setRemoving(true); setEditing(false); }} className={button}>Remove {server.name}</button>
      </>}
    </div>
    {editing && <EditServerForm key={server.address} server={server} onSaved={() => { setEditing(false); onChanged(); }} onCancel={() => setEditing(false)} />}
    {removing && <div className="mt-3 rounded-lg bg-card p-3 text-[12px]">
      <p>Remove {server.name}? The engine entries Murage wrote for it are removed too. Bots pointed at its models will need another model.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void remove()} className={primary}>Remove this server</button>
        <button type="button" disabled={busy} onClick={() => setRemoving(false)} className={button}>Cancel</button>
      </div>
    </div>}
    {cleanup && <p role="status" className="mt-2 text-[12px] text-warning">{cleanup}</p>}
    {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
  </section>;
}

export function LocalModelsSettings({ startAdding = false, focusAdd = false }: { startAdding?: boolean; focusAdd?: boolean } = {}) {
  const [snapshot, setSnapshot] = useState<LocalModelsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(startAdding);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const addPanel = useRef<HTMLDivElement>(null);
  const asked = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    if (!startAdding) return;
    setAdding(true);
    addPanel.current?.querySelector<HTMLInputElement>("form input")?.focus();
  }, [startAdding]);

  const reload = useCallback(async () => {
    // The list asked for last is the one shown: an earlier one may tell of the time before a change.
    const mine = ++asked.current, last = () => mounted.current && mine === asked.current;
    setLoading(true); setError("");
    try {
      const reading: Promise<LocalModelsListResponse> = api(LOCAL_MODELS_ROUTES.list);
      window.dispatchEvent(new CustomEvent(LOCAL_MODELS_CHANGED_EVENT, { detail: reading }));
      const result = await reading;
      if (last()) { setSnapshot(result); setNow(Date.now()); }
    } catch (cause) {
      if (last()) setError(failureMessage(cause, `load ${LOCAL_MODELS_TITLE.toLowerCase()}`));
    } finally {
      if (last()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    // Brought here from the picker's "No local server detected" row or from an
    // Engines row: land on the section and on the action, not near it.
    const open = () => {
      root.current?.scrollIntoView?.({ block: "start" });
      addButton.current?.focus();
    };
    window.addEventListener(OPEN_LOCAL_MODELS_EVENT, open);
    return () => { mounted.current = false; window.removeEventListener(OPEN_LOCAL_MODELS_EVENT, open); };
  }, [reload]);

  useEffect(() => {
    if (focusAdd) {
      root.current?.scrollIntoView?.({ block: "start" });
      addButton.current?.focus();
    }
  }, [focusAdd]);

  const onTested = (serverId: string, model: string, result: LocalToolTestResponse) => {
    setSnapshot(current => current && {
      ...current,
      servers: current.servers.map(server => server.id !== serverId ? server : {
        ...server,
        models: server.models.map(row => row.model !== model ? row : { ...row, test: result.test, engines: result.engines }),
      }),
    });
  };

  const redrawn = newSettingsPages(true);
  const changed = () => void reload();
  const servers = snapshot?.servers ?? [];
  return <section ref={root} id="local-models" aria-labelledby="local-models-title" className="min-w-0 rounded-xl border border-hairline/40 p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="local-models-title" className="text-[15px] font-medium text-ink">{LOCAL_MODELS_TITLE}</h3>
      <button type="button" disabled={loading} onClick={changed} aria-label={`Check for ${LOCAL_MODELS_TITLE.toLowerCase()} again`} className={button}>
        <RefreshCw size={13} className={loading ? "animate-spin" : ""} aria-hidden />
      </button>
    </div>
    {!redrawn && <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{LOCAL_MODELS_INTRO}</p>}
    {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    {loading && !snapshot && <p role="status" className="mt-3 text-[13px] text-ink-secondary">Checking this computer for model servers…</p>}
    {snapshot && servers.length === 0 && <div className="mt-3 rounded-lg border border-hairline/40 bg-inset/40 p-3">
      <p className="text-[13px] text-ink">No model server is running on this computer.</p>
      <p className="mt-1 break-words text-[12px] leading-relaxed text-ink-secondary">{lookedLine(snapshot.looked)}</p>
      <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">Start one of those, or add a server running somewhere else on your network.</p>
    </div>}
    <div className="mt-3 space-y-4">
      {servers.map(server => <ServerCard key={server.id} server={server} now={now} onChanged={changed} onTested={onTested} />)}
    </div>
    <div ref={addPanel} className="mt-3">
      <button ref={addButton} data-setting-control="local-models-heading" type="button" disabled={adding} onClick={() => setAdding(true)} aria-expanded={adding} className={`${redrawn ? button : primary} inline-flex items-center gap-1.5`}>
        <Plus size={13} aria-hidden />Add a server
      </button>
      {adding && <AddServerForm onAdded={() => { setAdding(false); changed(); }} onCancel={() => setAdding(false)} />}
    </div>
    <p className="mt-3 text-[11px] leading-relaxed text-ink-secondary">{redrawn ? LOCAL_MODELS_ENGINES : LOCAL_MODELS_FOOTER}</p>
  </section>;
}
