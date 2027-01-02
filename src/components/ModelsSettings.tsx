import { sw } from "@/lib/settings-words";
import { FluxMark } from "./ProviderIcons";
import { useFrameDraft } from "@/lib/settings-drafts";
import { Fragment, Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { orderedModelMetadata, preloadModelMetadata, subscribeModelMetadata, modelMetadataRevision, type FillableModelRow } from "@/lib/model-metadata";
import { Card, InAdvanced, Part, Switch } from "./SettingsPrimitives";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { configAfterFluxKeyChange } from "@/lib/spend-meter";
import { modelKeyPaste } from "../../shared/key-extract";
import type { KeyProviderPreset, ProviderCatalog, ProviderConnectionMutation, ProviderModel, ProviderPreset, PublicProviderConnection, SignInPreset } from "../../shared/provider-connections";
import { t } from "@/lib/i18n";
import type { FluxConnectionMutation, FluxConnectionStatus } from "../../shared/flux-connection";
import { usableChatModel } from "@/lib/provider-model-picker";
import { FluxRouterConnection } from "./FluxRouterConnection";
import { LocalModelsSettings } from "./LocalModelsSettings";
// Plan sign-in (ChatGPT, Grok): its own chunk, fetched when Models opens.
const SubscriptionSignIn = lazy(() => import("./SubscriptionSignIn"));

type Snapshot = { connections: PublicProviderConnection[]; storage: "encrypted" | "local-config" };
const labels: Record<ProviderPreset, string> = { anthropic: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter", deepseek: "DeepSeek", mistral: "Mistral", flux: "Flux Router", groq: "Groq", xai: "xAI", requesty: "Requesty", google: "Google", chatgpt: "ChatGPT", supergrok: "Grok" };
const presets = (Object.keys(labels) as ProviderPreset[]).filter((preset): preset is KeyProviderPreset => preset !== "flux" && preset !== "chatgpt" && preset !== "supergrok");
const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const button = `min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`;
const notifyConnectionsChanged = () => window.dispatchEvent(new Event("murage:provider-connections-changed"));
const input = `min-h-11 min-w-0 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink ${focus}`;
/** Shared by the Flux and provider catalog cards; search follows ordering so
 * an older version never acquires a newest mark just because of the query. */
export function ModelCatalogRows({ models, query = "", searchContext = "", showCapabilities = true }: {
  models: readonly (FillableModelRow & { id: string })[]; query?: string; searchContext?: string; showCapabilities?: boolean;
}) {
  const ordered = orderedModelMetadata(models).filter(model => !query || `${model.label} ${model.id} ${searchContext}`.toLowerCase().includes(query));
  return <>{ordered.map((model, index) => <div key={model.id} data-model-id={model.id}>
    {model.older && !ordered[index - 1]?.older && <div data-model-older-divider className="pt-2 text-[11px] font-medium text-ink-secondary">Older versions</div>}
    <div className="border-t border-hairline/30 py-3"><p className="break-words text-[13px]">{model.label}</p><p className="break-all text-[11px] text-ink-secondary">{model.id}</p>
    {showCapabilities && <p className="mt-1 text-[11px] text-ink-secondary">{model.contextWindow ? `${model.contextWindow.toLocaleString()} context tokens` : "Context not listed"}{model.capabilities?.tools ? " · Tools" : ""}{model.capabilities?.vision ? " · Image input" : ""}</p>}</div>
  </div>)}</>;
}
function chatModels(connection: PublicProviderConnection): ProviderModel[] {
  return orderedModelMetadata(connection.catalog.models).filter(model => usableChatModel(model) && !model.outputModalities.some(type => type === "image" || type === "video"));
}
/** The one line under a connection's name. 1.0.21: a fetched list with no chat model in it never reads "0 chat models
 *  listed", and a connection that needs attention says it is not used until the reason below it is fixed (never "manage
 *  it" on the page the owner is already on). */
export function connectionStatusLine(connection: PublicProviderConnection, chatModelCount: number): string {
  if (connection.signIn?.state === "needs-sign-in") return t("modelSignIn.rowEnded");
  if (connection.state === "saved") return connection.signIn ? t("modelSignIn.rowNotFetched") : "Key saved · model list not fetched";
  if (connection.state === "needs-attention") return "Not in use until the problem below is fixed";
  if (chatModelCount === 0 && connection.signIn) return t("modelPicker.catalogUnavailable");
  if (chatModelCount === 0) return "Key saved · this provider's list has no chat models Murage can use yet. Refresh models to check again.";
  return sw("settings.ai.listReady");
}
const providerMismatch = "The key does not match this provider. Check the provider and try again.";
function failureMessage(error: unknown, action: string): string {
  const message = error instanceof Error ? error.message : "";
  if (/changed|revision|stale/i.test(message)) return "This connection changed. Refresh the list before saving.";
  if (/admin key/i.test(message)) return "Use an inference API key, not an admin key.";
  if (/different provider|does not match/i.test(message)) return providerMismatch;
  return `Could not ${action}. Check the connection and try again.`;
}

function modelKeyInput(raw: string) {
  const { value, detected, count } = modelKeyPaste(raw);
  const candidates = detected.filter(preset => preset !== "flux");
  const issue = count > 1 ? "Paste one API key at a time."
    : detected.length === 1 && detected[0] === "flux" ? "Use the Flux Router card above to connect or replace your key."
    : count === 1 && !candidates.length ? "This key is not a supported model key. Use Add a key below for service keys."
    : raw && !value ? "Paste a model API key" : "";
  return { value, candidates, issue };
}

/** This editor updates the existing slot; it never reads or copies its saved key. */
function ExistingKey({ id, label, configured, onSaved, settingControl, onFocused }: { settingControl?: string; id: string; label: string; configured: boolean; onSaved: (status: ConfigStatus) => void; onFocused?: () => void }) {
  const key = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  useFrameDraft(hasValue);
  const [removing, setRemoving] = useState(false);
  const running = useRef(false);
  useEffect(() => { const element = key.current; return () => { if (element) element.value = ""; }; }, []);
  useEffect(() => {
    if (!onFocused) return;
    key.current?.focus();
    onFocused();
  }, [onFocused]);
  const save = async (remove = false) => {
    if (running.current || !remove && !key.current?.value.trim()) return;
    running.current = true; setBusy(true); setError(""); setNotice("");
    const value = remove ? "" : key.current!.value.trim();
    try {
      const credential = id === "opencode" ? "opencodeGoApiKey" : id === "legacy-xai" ? "xaiApiKey" : id === "legacy-openai-image" ? "openaiImageApiKey" : null;
      const patch = id === "opencode" ? { opencodeGo: { apiKey: value } } : id === "legacy-xai" ? { xai: { key: value } } : id === "legacy-openai-image" ? { imageGen: { key: value } } : { openaiCompat: { key: value } };
      const status: ConfigStatus = credential && window.muragebox?.setCredential
        ? await window.muragebox.setCredential(credential, value)
        : await api("/api/config", { method: "PUT", body: JSON.stringify(patch) });
      if (key.current) key.current.value = ""; setHasValue(false); setRemoving(false); onSaved(status); setNotice(remove ? "Saved key removed." : "Existing connection updated.");
    } catch (cause) { setError(failureMessage(cause, "update this existing key")); }
    finally { running.current = false; setBusy(false); }
  };
  return <div className="mt-4 space-y-2">
    <label className="block text-[13px] text-ink">{label}
      <input ref={key} type="password" data-setting-control={settingControl} aria-label={`${label} key`} autoComplete="off" spellCheck={false} maxLength={4096} defaultValue="" placeholder={configured ? "Key saved · paste a replacement" : "Paste a key"} disabled={busy} onInput={() => { setHasValue(Boolean(key.current?.value.trim())); setError(""); }} className={`${input} mt-1.5`} />
    </label>
    <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={busy || !hasValue} onClick={() => void save()}>{busy ? "Saving…" : `Save ${label} key`}</button>{configured && <button type="button" className={button} disabled={busy} onClick={() => setRemoving(true)}>Remove {label} key</button>}</div>
    {removing && <div className="rounded-lg bg-card p-3 text-[12px]"><p>Remove the saved {label} key? Bots using it will need another connection.</p><div className="mt-2 flex gap-2"><button type="button" className={button} disabled={busy} onClick={() => void save(true)}>Confirm key removal</button><button type="button" className={button} disabled={busy} onClick={() => setRemoving(false)}>Cancel</button></div></div>}
    {notice && <p role="status" className="text-[12px] text-success">{notice}</p>}{error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
  </div>;
}

export function SettingsFlux({ flux, setFlux, page, benefits, children, overviewConnect }: {
  flux: FluxConnectionStatus | null; setFlux: (status: FluxConnectionStatus) => void; page?: "overview" | "models"; benefits?: ReactNode; children?: ReactNode;
  overviewConnect?: () => void;
}) {
  const { state, dispatch } = useStore();
  // A Flux key change: the local copy drops the old key's fingerprint, then the server's config replaces it (UX-L2C pull).
  const fluxKeyChanged = (configured: boolean) => {
    if (state.config) dispatch({ type: "configStatus", config: configAfterFluxKeyChange(state.config, configured) });
    void api("/api/config").then((config: ConfigStatus) => dispatch({ type: "configStatus", config })).catch(() => { /* the next config frame brings it */ });
  };
  const fluxChanged = async (change: FluxConnectionMutation) => {
    let status: FluxConnectionStatus;
    if (window.muragebox) {
      if (!window.muragebox.mutateFluxConnection) throw new Error("Secure Flux Router storage is unavailable.");
      status = await window.muragebox.mutateFluxConnection(change);
    } else status = await api("/api/flux-connection/mutate", { method: "POST", body: JSON.stringify(change) });
    setFlux(status);
    fluxKeyChanged(status.configured);
    notifyConnectionsChanged();
  };
  const fluxTest = async () => {
    const result: { modelCount: number; error?: string } = await api("/api/flux-connection/test", { method: "POST" });
    notifyConnectionsChanged();
    return result;
  };
  return (
    <FluxRouterConnection configured={flux?.configured ?? null} conflict={flux?.conflict} choices={flux?.choices} saveBlocked={flux?.saveBlocked} deletesWaiting={flux?.deletesWaiting} page={page} revision={flux?.revision} benefits={benefits}
      onSave={async key => { if (!flux) throw new Error("Flux status is unavailable"); await fluxChanged({ action: flux.configured ? "replace" : "connect", revision: flux.revision, key }); }}
      onSignin={fluxDesktopSigninEnabled(state.config) && window.muragebox?.fluxSignin ? async () => {
        if (!flux) throw new Error("Flux status is unavailable");
        const result = await window.muragebox!.fluxSignin!.start({ action: flux.configured ? "replace" : "connect", revision: flux.revision });
        if (!result.ok) throw new Error(result.message);
        setFlux(result.status);
        fluxKeyChanged(result.status.configured);
        notifyConnectionsChanged();
      } : undefined}
      onCancelSignin={() => window.muragebox?.fluxSignin?.cancel()} overviewConnect={overviewConnect}
      onSelect={async connectionId => { if (!flux) throw new Error("Flux status is unavailable"); await fluxChanged({ action: "select", revision: flux.revision, connectionId }); }}
      onTest={fluxTest}
      onDisconnect={async () => { if (!flux) throw new Error("Flux status is unavailable"); await fluxChanged({ action: "disconnect", revision: flux.revision }); }}>
      {children}
    </FluxRouterConnection>
  );
}

/** The one "models.providers" card, or (split) nothing around pieces that each go to a slot of their own. */
function Whole({ split, children }: { split?: true; children: ReactNode }) { return split ? <>{children}</> : <Part id="models.providers">{children}</Part>; }
function Piece({ split, id, children }: { split?: true; id: string; children: ReactNode }) { return split ? <Part id={`models.${id}`}>{children}</Part> : <>{children}</>; }

/** `split`: the redrawn Models page puts each account's own controls behind its row, so every piece goes to a slot of its own
 *  (components/settings/ModelAccounts.tsx) instead of the one "models.providers" card. What a piece does is the same. */
export function ModelsSettings({ openAIOnly = false, split, signInNow = null, onAvailable, children, onAdd, focusExistingKey, fluxBenefits }: {
  children?: (connections: PublicProviderConnection[] | null | undefined) => ReactNode;
  onAvailable?: (plans: SignInPreset[]) => void;
  focusExistingKey?: { id: string; onFocused: () => void };
  fluxBenefits?: ReactNode;
  /** Called at the press that saves a key, before anything is waited for. What it returns is told of that key's connection alone. */ onAdd?: () => (connection: PublicProviderConnection) => void; openAIOnly?: boolean; split?: true; signInNow?: { plan: SignInPreset; press: number } | null } = {}) {
  useSyncExternalStore(subscribeModelMetadata, modelMetadataRevision, modelMetadataRevision);
  useEffect(() => { void preloadModelMetadata(); }, []);
  const { state, dispatch } = useStore();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [busy, setBusy] = useState<string | null>(null), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [hints, setHints] = useState<KeyProviderPreset[]>([]), [chosen, setChosen] = useState<KeyProviderPreset | null>(null), [hasKey, setHasKey] = useState(false), [keyIssue, setKeyIssue] = useState("");
  const [query, setQuery] = useState(""), [editing, setEditing] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<{ id: string; revision: string } | null>(null);
  const replacement = useRef<HTMLInputElement>(null);
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (!replacing && returnTo.current) {
      document.getElementById(returnTo.current)?.focus();
      returnTo.current = null;
    }
  }, [replacing]);
  const [removing, setRemoving] = useState<{ id: string; label: string; revision: string } | null>(null);
  const [flux, setFlux] = useState<FluxConnectionStatus | null>(null), [fluxError, setFluxError] = useState("");
  const key = useRef<HTMLInputElement>(null), name = useRef<HTMLInputElement>(null), rename = useRef<HTMLInputElement>(null), running = useRef(false);
  useFrameDraft(() => Boolean(hasKey || replacement.current?.value || name.current?.value || rename.current?.value !== rename.current?.defaultValue));
  const mounted = useRef(true);
  const readList = async () => {
    const [listResult, fluxResult] = await Promise.allSettled([api("/api/provider-connections"), api("/api/flux-connection")]);
    if (mounted.current) {
      setFlux(fluxResult.status === "fulfilled" ? fluxResult.value as FluxConnectionStatus : null);
      setFluxError(fluxResult.status === "fulfilled" ? "" : "Flux Router setup is unavailable. Your saved keys are unchanged. Refresh connections to try again.");
    }
    if (listResult.status === "rejected") throw listResult.reason;
    const next: Snapshot = listResult.value;
    if (mounted.current) setSnapshot(next);
    return next;
  };
  const reload = async () => {
    if (running.current) return; running.current = true; setBusy("list"); setError("");
    try { await readList(); setRemoving(null); } catch (cause) { setError(failureMessage(cause, "load model connections")); }
    finally { running.current = false; if (mounted.current) setBusy(null); }
  };
  useEffect(() => {
    mounted.current = true; const element = key.current; void reload();
    const changed = () => { void reload(); }; window.addEventListener("murage:provider-connections-changed", changed);
    const checked = (event: Event) => {
      if (!running.current) setSnapshot(previous => previous && { ...previous, connections: (event as CustomEvent<PublicProviderConnection[]>).detail });
    };
    window.addEventListener("murage:model-catalog-checked", checked);
    return () => {
      mounted.current = false;
      if (element) element.value = "";
      window.removeEventListener("murage:provider-connections-changed", changed);
      window.removeEventListener("murage:model-catalog-checked", checked);
    };
  }, []);
  const recognize = () => {
    const raw = key.current?.value.trim() ?? "";
    const { candidates, issue } = modelKeyInput(raw);
    setHasKey(Boolean(raw)); setHints(candidates); setChosen(openAIOnly ? "openai" : candidates.length === 1 ? candidates[0] : null); setError("");
    setKeyIssue(openAIOnly && candidates.length && !candidates.includes("openai") ? t("engineChoice.openai") : issue);
  };
  const mutate = async (change: ProviderConnectionMutation): Promise<Snapshot> => {
    if (window.muragebox) {
      if (!window.muragebox.mutateProviderConnection) throw new Error("Secure model connection storage is unavailable.");
      return window.muragebox.mutateProviderConnection(change);
    }
    return api("/api/provider-connections/mutate", { method: "POST", body: JSON.stringify(change) });
  };
  const refresh = async (id: string) => {
    if (running.current) return; running.current = true; setBusy(id); setError(""); setNotice("");
    try { const catalog: ProviderCatalog = await api(`/api/provider-connections/${encodeURIComponent(id)}/refresh`, { method: "POST" }); notifyConnectionsChanged(); await readList(); setNotice(catalog.error ? "The saved connection needs attention. Its last available models are shown below." : "Model list refreshed."); }
    catch (cause) { setError(failureMessage(cause, "refresh this model list")); }
    finally { running.current = false; setBusy(null); }
  };
  const add = async () => {
    if (running.current || !chosen || !hasKey || keyIssue) return;
    const { value, issue } = modelKeyInput(key.current?.value.trim() ?? "");
    if (!value || issue) return;
    const label = name.current?.value.trim();
    const oldIds = new Set(snapshot?.connections.map(connection => connection.id));
    running.current = true; setBusy("create"); setError(""); setNotice("");
    const connected = onAdd?.();
    try {
      const next = await mutate({ action: "create", preset: chosen, key: value, ...(label ? { label } : {}) });
      if (key.current) key.current.value = ""; if (name.current) name.current.value = "";
      setHasKey(false); setHints([]); setChosen(null); setSnapshot(next); setNotice("Connection saved."); notifyConnectionsChanged();
      const added = next.connections.filter(connection => !connection.legacy && !oldIds.has(connection.id) && connection.preset === chosen);
      if (added.length === 1) {
        try { const catalog: ProviderCatalog = await api(`/api/provider-connections/${encodeURIComponent(added[0].id)}/refresh`, { method: "POST" }); notifyConnectionsChanged();
          const saved = (await readList()).connections.find(row => row.id === added[0].id);
          if (catalog.error || !saved) setNotice("Connection saved. Check its model list below for details.");
          else if (mounted.current) connected?.(saved); }
        catch { setNotice("Connection saved. Refresh its model list below when the provider is available."); }
      }
    } catch (cause) { setError(failureMessage(cause, "save this model connection")); }
    finally { running.current = false; setBusy(null); }
  };
  const changeConnection = async (change: ProviderConnectionMutation) => {
    if (running.current) return; running.current = true; setBusy(change.action === "create" ? "create" : change.id); setError(""); setNotice("");
    try { setSnapshot(await mutate(change)); notifyConnectionsChanged(); setEditing(null); setRemoving(null); if (change.action === "update" && change.key !== undefined) setReplacing(null); setNotice("Connection updated."); }
    catch (cause) { setError(failureMessage(cause, "change this connection")); }
    finally { running.current = false; setBusy(null); }
  };
  const replace = (preset: ProviderPreset) => {
    const field = replacement.current;
    if (!field || !replacing || running.current) return;
    const { value, candidates, issue } = modelKeyInput(field.value.trim());
    field.value = "";
    if (issue || (candidates.length && !candidates.some(candidate => candidate === preset))) {
      setError(issue || providerMismatch);
      setNotice("");
      return;
    }
    if (value) void changeConnection({ action: "update", ...replacing, key: value });
  };
  const existingSaved = (status: ConfigStatus) => { dispatch({ type: "configStatus", config: status }); notifyConnectionsChanged(); void reload(); };
  const search = query.trim().toLowerCase();
  const fluxConnection = snapshot?.connections.find(connection => connection.id === "legacy-flux");
  const keyForm = <>
      <form className="mt-4 space-y-3" onSubmit={event => { event.preventDefault(); void add(); }}>
        <label className="block text-[13px]">{openAIOnly ? t("engineChoice.openai") : "API key"}<input ref={key} type="password" data-setting-control="models-heading" aria-label={openAIOnly ? t("engineChoice.openai") : "Model API key"} defaultValue="" autoComplete="off" spellCheck={false} maxLength={4096} disabled={Boolean(busy)} onInput={recognize} placeholder="Paste a model API key" className={`${input} mt-1.5`} /></label>
        {!openAIOnly && hasKey && !keyIssue && (hints.length === 1 ? <p className="text-[12px] text-success">Recognized as {labels[hints[0]]}. Nothing is sent until you add the connection.</p> : <fieldset><legend className="text-[12px] text-ink-secondary">Which provider issued this key?</legend><div className="mt-2 grid grid-cols-2 gap-2">{(hints.length ? hints : presets).map(preset => <button key={preset} type="button" aria-pressed={chosen === preset} disabled={Boolean(busy)} onClick={() => setChosen(preset)} className={`${button} ${chosen === preset ? "ring-2 ring-accent" : ""}`}>{labels[preset]}</button>)}</div></fieldset>)}
        {keyIssue && <p role="alert" className="text-[12px] text-danger">{keyIssue}</p>}
        {!openAIOnly && <label className="block text-[13px]">Connection name <span className="text-ink-secondary">(optional)</span><input ref={name} aria-label="Connection name (optional)" defaultValue="" maxLength={80} disabled={Boolean(busy)} placeholder="For example: Work account" className={`${input} mt-1.5`} /></label>}
        <button type="submit" disabled={!snapshot || Boolean(busy) || !hasKey || !chosen || Boolean(keyIssue)} className={button}>{busy === "create" ? "Saving connection…" : "Add connection"}</button>
      </form>
      <p className="mt-3 text-[11px] leading-relaxed text-ink-secondary">{snapshot?.storage === "encrypted" ? "New connections are encrypted by your operating system. Saved keys are never shown." : snapshot ? "Development mode uses local configuration storage, not OS encryption." : "Loading connection storage…"}</p>
  </>;
  if (openAIOnly || onAdd) return <div>{keyForm}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
  </div>;
  // The model lists have a card of their own, so with every row closed they still stand there (split).
  const fluxList = flux?.configured && !flux.conflict && fluxConnection && <InAdvanced part="models.catalogs"><section aria-label="Flux Router models" className="rounded-xl bg-card p-4"><h4 className="text-[14px] font-medium text-ink"><FluxMark className="me-1 inline-block align-middle" />Flux Router</h4><div className="mt-2 max-h-80 overflow-y-auto"><ModelCatalogRows models={chatModels(fluxConnection)} query={search} searchContext="Flux Router" showCapabilities={false} /></div>{fluxConnection.catalog.error && <p className="mt-2 text-[12px] text-danger">{fluxConnection.catalog.error.message}</p>}{fluxConnection.catalog.stale && <p className="mt-2 text-[12px] text-ink-secondary">Showing the last saved catalog. Test connection to check for updates.</p>}</section></InAdvanced>;
  const plans = snapshot?.connections ?? [], plansChanged = () => { notifyConnectionsChanged(); void reload(); };
  const openCodeKey = <ExistingKey settingControl="existing-keys-heading" id="opencode" label="OpenCode provider" configured={state.config?.opencodeGo?.configured ?? false} onSaved={existingSaved} />;
  const oldKeys = (snapshot?.connections ?? []).filter(connection => connection.legacy && ["legacy-openai-image", "legacy-xai", "legacy-openai-compatible"].includes(connection.id));
  const oldKey = (connection: PublicProviderConnection) => <ExistingKey key={connection.id} id={connection.id} label={connection.label} configured={connection.configured} onSaved={existingSaved}
    onFocused={focusExistingKey?.id === connection.id ? focusExistingKey.onFocused : undefined} />;
  return <div className="min-w-0 space-y-5 empty:hidden">
    {children?.(snapshot?.connections ?? (error ? null : undefined))}
    <Whole split={split}>
    <Piece split={split} id="flux">
    <SettingsFlux page={split ? "models" : undefined} flux={flux} setFlux={setFlux} benefits={fluxBenefits}>
      {fluxError && <p role="alert" className="mt-2 text-[12px] leading-relaxed text-danger">{fluxError}</p>}
      {!split && fluxList}
    </SettingsFlux>
    </Piece>
    {split && fluxList}
    {(!split || onAvailable) && <Suspense fallback={null}><SubscriptionSignIn split={split} startNow={signInNow} onAvailable={onAvailable} connections={plans} onChanged={plansChanged} /></Suspense>}
    <Piece split={split} id="add">
    <section aria-labelledby="models-title" className="rounded-xl border border-hairline/40 p-4">
      <h3 id="models-title" className="text-[15px] font-medium text-ink">Model connections</h3>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">Paste one model API key. Recognition happens on this computer; unclear keys need a provider choice.</p>
      <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">API usage goes through that provider account, separately from engine subscriptions.</p>
      {keyForm}
    </section>
    </Piece>
    </Whole>
    <InAdvanced part="models.catalogs"><div tabIndex={-1} className="outline-none"><Card title="Model catalogs" subtitle="The chat models each connection lists. Search them here, or refresh a connection to fetch its newest list."><label className="block min-w-0"><span className="sr-only">Search chat models</span><input value={query} onChange={event => setQuery(event.target.value)} data-setting-control="model-catalogs-heading" aria-label="Search chat models" placeholder="Search chat models or accounts" className={input} /></label></Card></div></InAdvanced>
    <Part id="models.catalogs">
    <div className="flex flex-wrap gap-2"><button type="button" disabled={Boolean(busy)} onClick={() => void reload()} className={button}>Refresh connections</button></div>
    {notice && <p role="status" className="text-[12px] text-success">{notice}</p>}{error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    {snapshot?.connections.length === 0 && <p className="text-[13px] text-ink-secondary">No additional model connections yet. Existing default keys are managed below.</p>}
    {!flux && snapshot?.connections.filter(connection => connection.preset === "flux").map(connection => <p key={connection.id} className="text-[12px] text-ink-secondary"><FluxMark className="me-1 inline-block align-middle" />Saved Flux connection: {connection.label}. Refresh connections to manage it in the Flux Router card.</p>)}
    </Part>
    <Whole split={split}>
    <Piece split={split} id="said">
    {notice && <p role="status" className="text-[12px] text-success">{notice}</p>}{error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </Piece>
    {snapshot?.connections.filter(connection => connection.preset !== "flux").map(connection => {
      const models = chatModels(connection);
      const list = <InAdvanced part="models.catalogs"><section aria-label={`${connection.label} models`} className="rounded-xl bg-card p-4"><h4 className="text-[14px] font-medium text-ink">{connection.label}</h4><div className="mt-2 max-h-80 overflow-y-auto"><ModelCatalogRows models={models} query={search} searchContext={`${connection.label} ${labels[connection.preset]}`} /></div>{split && connection.catalog.error && <p className="mt-2 break-words text-[12px] text-danger">{connection.catalog.error.message}</p>}</section></InAdvanced>;
      return <Fragment key={connection.id}>
        {split && !connection.legacy && !connection.signIn && <Part id={`models.replace.${connection.id}`}>
          {replacing?.id === connection.id ? (
            <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); replace(connection.preset); }}>
              <label className="min-w-0 flex-1 text-[13px]">{sw("settings.ai.newValue")}
                <input ref={replacement} type="password" autoComplete="new-password" spellCheck={false} required maxLength={4096}
                  autoFocus disabled={Boolean(busy)} className={input} />
              </label>
              <button type="submit" className={button} disabled={Boolean(busy)}>{sw("settings.ai.replaceAction")}</button>
              <button type="button" className={button} disabled={Boolean(busy)} onClick={() => setReplacing(null)}>{t("projects.common.cancel")}</button>
            </form>
          ) : <button type="button" className={button} disabled={Boolean(busy) || replacing !== null}
            id={`replace-${connection.id}`} aria-label={sw("settings.ai.replaceName", { name: connection.label })}
            onClick={event => { returnTo.current = event.currentTarget.id; setReplacing({ id: connection.id, revision: connection.revision }); }}>
            {sw(connection.keyRejected ? "settings.ai.replaceAction" : "settings.ai.replace")}
          </button>
          }
        </Part>}
        <Piece split={split} id={`connection.${connection.id}`}><section aria-label={`${connection.label} connection`} className="min-w-0 rounded-xl border border-hairline/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><h4 className="break-words text-[14px] font-medium">{connection.label}</h4><p className="text-[12px] text-ink-secondary">{labels[connection.preset]} · {connection.legacy ? "Existing default" : connection.enabled ? "Enabled" : "Disabled"}</p></div>{!connection.legacy && !connection.signIn && <div className="flex min-h-11 items-center gap-2 text-[12px]"><span aria-hidden="true">Use connection</span><Switch aria-label={`Use ${connection.label}`} checked={connection.enabled} disabled={Boolean(busy)} onClick={() => void changeConnection({ action: "update", id: connection.id, revision: connection.revision, enabled: !connection.enabled })} className={focus} /></div>}</div>
        {!connection.keyRejected && <p className="mt-2 text-[12px] text-ink-secondary">{connectionStatusLine(connection, models.length)}</p>}
        {connection.catalog.error && <p className="mt-2 break-words text-[12px] text-danger">{connection.catalog.error.message}</p>}
        {connection.catalog.stale && connection.catalog.fetchedAt && <p className="mt-1 text-[12px] text-ink-secondary">Showing last saved models from {new Date(connection.catalog.fetchedAt).toLocaleString()}.</p>}
        <div className="mt-3 flex flex-wrap gap-2"><button type="button" className={button} disabled={Boolean(busy)} onClick={() => void refresh(connection.id)}>Refresh models for {connection.label}</button>{split && (connection.legacy || connection.signIn) ? null : connection.legacy ? <a href="#existing-model-keys" className={`flex min-h-11 items-center rounded-lg px-3 text-[12px] text-accent ${focus}`}>Manage existing key below</a> : connection.signIn ? <a href="#signin-heading" className={`flex min-h-11 items-center rounded-lg px-3 text-[12px] text-accent ${focus}`}>{t("modelSignIn.rowManage")}</a> : <><button type="button" className={button} disabled={Boolean(busy)} onClick={() => setEditing(connection.id)}>Rename {connection.label}</button><button type="button" className={button} disabled={Boolean(busy)} onClick={() => setRemoving({ id: connection.id, label: connection.label, revision: connection.revision })}>Remove {connection.label}</button></>}</div>
        {editing === connection.id && <form className="mt-3 flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); const value = rename.current?.value.trim(); if (value) void changeConnection({ action: "update", id: connection.id, revision: connection.revision, label: value }); }}><input ref={rename} aria-label={`New name for ${connection.label}`} defaultValue={connection.label} maxLength={80} className={`${input} flex-1`} disabled={Boolean(busy)} /><button className={button} disabled={Boolean(busy)}>Save name</button><button type="button" className={button} onClick={() => setEditing(null)}>Cancel rename</button></form>}
        {removing?.id === connection.id && <div className="mt-3 rounded-lg bg-card p-3 text-[12px]"><p>Remove {removing.label}? Its saved key will be removed. Bots using it will need another connection.</p><div className="mt-2 flex flex-wrap gap-2"><button type="button" className={button} disabled={Boolean(busy)} onClick={() => void changeConnection({ action: "remove", id: removing.id, revision: removing.revision })}>Remove saved connection</button><button type="button" className={button} onClick={() => setRemoving(null)}>Cancel removal</button></div></div>}
        {!split && list}
        <p className="mt-2 text-[11px] leading-relaxed text-ink-secondary">Catalog information is not a successful model test. Image and video models are excluded from this chat list.</p>
      </section></Piece>{split && list}</Fragment>;
    })}
    </Whole>
    {/* Spec V1: permanent, never conditional on anything having been detected. */}
    <InAdvanced part="models.local-servers"><LocalModelsSettings /></InAdvanced>
    {split && <>{[["opencode", openCodeKey] as const, ...oldKeys.map(each => [each.id, oldKey(each)] as const)].map(([id, key]) => <Part key={id} id={`models.old-key.${id}`}>{key}<p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">Saving can reload engines and interrupt running tasks.</p></Part>)}</>}
    {!split && <Part id="models.existing-keys">
    <section id="existing-model-keys" aria-labelledby="existing-keys-title" className="rounded-xl border border-hairline/40 p-4">
      <h3 id="existing-keys-title" className="text-[14px] font-medium">Existing/default connections</h3><p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">These update the keys already used by existing setups. No keys are copied into new connections. Saving can reload engines and interrupt running tasks.</p>
      {openCodeKey}
      {oldKeys.map(oldKey)}
    </section>
    </Part>}
  </div>;
}
