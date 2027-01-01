import { orderModels } from "../../shared/model-order";
import { OrderedModelOptions } from "./OrderedModelOptions";
import { Suspense, useEffect, useRef, useState } from "react";
import { IMAGE_GENERATION_REFERENCE_MAX } from "../../shared/media-assets";
import { IMAGE_BUDGET_NOTES, fluxImageModelLabel, ratioLabel, type ImageModelCapabilities, type SizeRule } from "../../shared/image-capabilities";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { SetRow } from "./settings/SettingRows";
import { Select } from "./ui/Field";
import { api } from "@/state/store";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { InAdvanced, Switch } from "./SettingsPrimitives";

/** Saved prompt blocks and reference packs load only when opened. */
const Library = retryableLazy(() => import("./ImageLibrary"));

/** Mirrors `ImageModelOption` in server/image-generation.ts. Capability fields
 * are optional here so a snapshot from an older server never crashes the view;
 * the view then states less, never more. */
export interface ImageModel {
  id: string; label: string; generate: boolean; edit: boolean;
  availability: "unverified" | "catalog-listed" | "verified" | "failed"; disabledReason?: string;
  /** The model's last check on this connection (ms since epoch), and why it failed. */
  lastGoodAt?: number; lastFailedAt?: number; lastError?: string;
  /** Flux: false when the key's own model list does not name it. */
  offeredToKey?: boolean;
  /** What the Flux catalogue says about the model, when it says. */
  status?: { state: string };
  qualities: string[]; sizes: string[];
  /** Most reference images the adapter sends for one edit; 0 when editing is unavailable. */
  maxReferences?: number;
  /** Why editing is unavailable for this model, when it is. */
  editUnavailableReason?: string;
  /** Edit-specific quality support when it differs from generation. */
  editQualities?: string[];
  /** The full per-model statement (image generation v2); absent from older servers. */
  capabilities?: ImageModelCapabilities;
  /** An older id standing for a base model at a fixed quality and size. */
  aliasOf?: string;
  /** Flux ends it soon: shown only to an owner who has it. */
  ending?: boolean;
}
export interface ImageSettingsSnapshot {
  enabled: boolean;
  connections: Array<{ id: string; label: string; provider: string }>;
  selected: { connectionId: string; model: string } | null;
  catalog: { connectionId: string; provider: string; defaultModel: string | null; models: ImageModel[]; capabilitySource?: "catalogue" | "built-in" } | null;
  /** Why the chosen connection's models could not be read. */
  catalogError?: string;
  /** What happens to a saved model that is ending, or has ended. */
  modelNotice?: string;
  /** The owner's "Check the default model once a day" (off by default). */
  dailyProbe?: boolean;
}
export interface ImageSettingsPatch { enabled?: boolean; connectionId?: string; model?: string; dailyProbe?: boolean }

/** "5 minutes ago", "2 hours ago", "3 days ago". Pure, for tests. */
export function relativeTime(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return sw("imageSettings.time.now");
  if (minutes < 60) return minutes === 1 ? sw("imageSettings.time.minute") : sw("imageSettings.time.minutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? sw("imageSettings.time.hour") : sw("imageSettings.time.hours", { count: hours });
  const days = Math.round(hours / 24);
  return days === 1 ? sw("imageSettings.time.day") : sw("imageSettings.time.days", { count: days });
}

/** What Murage knows about whether this model works for this key: its own
 * last check first, then the provider's list. A failed model is marked,
 * never hidden. Pure, for tests. */
export function imageModelCheckLines(model: ImageModel, now = Date.now()): string[] {
  const lines: string[] = [];
  if (model.availability === "failed" && model.lastFailedAt !== undefined) lines.push(sw("imageSettings.check.failed", { when: relativeTime(model.lastFailedAt, now), reason: model.lastError || sw("imageSettings.check.noReason") }));
  if (model.lastGoodAt !== undefined) lines.push(sw("imageSettings.check.lastWorked", { when: relativeTime(model.lastGoodAt, now) }));
  if (model.offeredToKey === false) lines.push(sw("imageSettings.check.notOffered"));
  if (model.status?.state) lines.push(sw("imageSettings.check.fluxStatus", { state: model.status.state }));
  if (!lines.length) lines.push(model.availability === "catalog-listed" ? sw("imageSettings.check.listed") : sw("imageSettings.check.notChecked"));
  return lines;
}

export type ImageModelCapability =
  | { kind: "disabled"; sentences: string[] }
  | { kind: "edits"; sentences: string[]; maxReferences: number | null }
  | { kind: "generates"; sentences: string[] };

/**
 * The truthful capability statement for one catalog model. `edit` is the only
 * thing that promises editing; a positive `maxReferences` on an `edit:false`
 * model is never read as support. The reference count shown is clamped to
 * Murage's shared cap so the settings can never advertise more than an edit
 * will accept. Pure, for tests.
 */
export function imageModelCapability(model: ImageModel): ImageModelCapability {
  if (model.disabledReason) return { kind: "disabled", sentences: [model.disabledReason] };
  if (!model.generate) return { kind: "disabled", sentences: [sw("imageSettings.model.disabled")] };
  if (!model.edit) return { kind: "generates", sentences: [sw("imageSettings.model.createsOnly"), model.editUnavailableReason?.trim() || sw("imageSettings.model.editUnavailable")] };
  const raw = model.maxReferences;
  const maxReferences = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 ? Math.min(raw, IMAGE_GENERATION_REFERENCE_MAX) : null;
  const sentences = [sw("imageSettings.model.createsAndEdits"),
    maxReferences === null ? sw("imageSettings.model.referenceLimitUnknown") : maxReferences === 1 ? sw("imageSettings.model.referenceLimitOne") : sw("imageSettings.model.referenceLimit", { count: maxReferences })];
  if (Array.isArray(model.editQualities)) {
    const qualities = model.editQualities.filter(quality => typeof quality === "string" && quality.trim());
    if (!qualities.length) sentences.push(sw("imageSettings.model.editNoQuality"));
    else if (qualities.join(",") !== model.qualities.join(",")) sentences.push(sw("imageSettings.model.editQualities", { qualities: qualities.join(", ") }));
  }
  return { kind: "edits", sentences, maxReferences };
}

/** A size rule in the reader's language. Pure, for tests. */
export function imageSizeRuleWords(rule: SizeRule): string {
  const n = (value: number) => value.toLocaleString("en-US");
  if (rule.kind === "free") {
    const base = sw("imageSettings.rule.free", { multiple: rule.multiple, min: ratioLabel(rule.minRatio), max: ratioLabel(rule.maxRatio), minPixels: n(rule.minPixels), maxPixels: n(rule.maxPixels), maxEdge: rule.maxEdge });
    return rule.experimentalAbovePixels ? `${base} ${sw("imageSettings.rule.experimental", { pixels: n(rule.experimentalAbovePixels) })}` : base;
  }
  if (rule.kind === "ratioTier") return sw("imageSettings.rule.ratioTier", { ratios: rule.ratios.join(", "), tiers: rule.tiers.join(", ") });
  // The card already says "Sizes:", so a list is just the sizes ("Sizes: Only these sizes: ..." read twice).
  return rule.sizes.length ? `${rule.sizes.join(", ")}.` : sw("imageSettings.rule.providerDefault");
}
const budgetNote = (note: string) => note === IMAGE_BUDGET_NOTES.notPublished ? sw("imageSettings.limits.notPublished") : note === IMAGE_BUDGET_NOTES.tokens ? sw("imageSettings.limits.tokens") : note;

/** A model's own limits in plain words, and for Flux whether they came from
 * the router or Murage's built-in table. Pure, for tests. */
export function imageModelLimits(capabilities: ImageModelCapabilities, source?: "catalogue" | "built-in"): string {
  const count = capabilities.maxPromptChars.toLocaleString("en-US");
  const budget = capabilities.promptBudgetNote ? sw("imageSettings.limits.budgetNote", { count, note: budgetNote(capabilities.promptBudgetNote).replace(/\.$/, "") }) : sw("imageSettings.limits.budget", { count });
  const details = source === "catalogue" ? ` ${sw("imageSettings.limits.fromFlux")}` : source === "built-in" ? ` ${sw("imageSettings.limits.builtIn")}` : "";
  return `${budget} ${sw("imageSettings.limits.sizes", { rule: imageSizeRuleWords(capabilities.sizeRule) })}${details}`;
}

/** The dropdown suffix for one model: what it can do here, at a glance. */
export function imageModelOptionLabel(model: ImageModel, defaultModel: string | null): string {
  const notes: string[] = [];
  if (model.id === defaultModel) notes.push(sw("imageSettings.option.default"));
  if (!model.generate || model.disabledReason) notes.push(sw("imageSettings.option.unavailable"));
  else notes.push(model.edit ? sw("imageSettings.option.edits") : sw("imageSettings.option.createsOnly"));
  return `${model.label} · ${notes.join(" · ")}`;
}

const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Provider credentials and generation stay on the server; this selects an existing connection. */
export function ImageSettings({ showLibrary = true }: { showLibrary?: boolean } = {}) {
  const [snapshot, setSnapshot] = useState<ImageSettingsSnapshot | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [probing, setProbing] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const request = async (patch?: ImageSettingsPatch, refresh = false) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(patch ? "save" : "load"); setError(""); setNotice("");
    try {
      const next: ImageSettingsSnapshot = await api(refresh ? "/api/images/settings?refresh=1" : "/api/images/settings", patch ? { method: "POST", body: JSON.stringify(patch) } : undefined);
      if (mounted.current) { setSnapshot(next); if (patch) setNotice(sw("imageSettings.saved")); }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : sw("imageSettings.loadFailed"));
    } finally {
      inFlight.current = false; if (mounted.current) setBusy(null);
    }
  };
  useEffect(() => { mounted.current = true; void request(); return () => { mounted.current = false; }; }, []);
  // One check, started by the owner's click after the confirmation line.
  const probe = async (connectionId: string, model: string) => {
    if (inFlight.current) return;
    inFlight.current = true; setProbing(true); setError(""); setNotice("");
    try {
      const result: { probe: { ok: boolean; errorMessage?: string }; settings: ImageSettingsSnapshot } = await api("/api/images/probe", { method: "POST", body: JSON.stringify({ connectionId, model }) });
      if (mounted.current) { setSnapshot(result.settings); if (result.probe.ok) setNotice(sw("imageSettings.check.passed")); else setError(result.probe.errorMessage ?? sw("imageSettings.check.failedPlain")); }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : sw("imageSettings.check.couldNotRun"));
    } finally { inFlight.current = false; if (mounted.current) setProbing(false); }
  };
  return <ImageSettingsView snapshot={snapshot} busy={busy} error={error} notice={notice} onChange={patch => void request(patch)} onRefresh={() => void request(undefined, true)}
    probing={probing} onProbe={(connectionId, model) => void probe(connectionId, model)} showLibrary={showLibrary} />;
}

export interface ImageSettingsViewProps {
  snapshot: ImageSettingsSnapshot | null;
  busy: "load" | "save" | null;
  error: string;
  notice: string;
  onChange: (patch: ImageSettingsPatch) => void;
  onRefresh: () => void;
  /** Owner-only model check. Absent in older views and tests. */
  probing?: boolean;
  onProbe?: (connectionId: string, model: string) => void;
  /** Settings > Images shows the library as a tab of its own, not a button. */
  showLibrary?: boolean;
}

/** Pure presentation of one settings snapshot. Every capability claim comes from the server's per-model record. */
export function ImageSettingsView({ snapshot, busy, error, notice, onChange, onRefresh, probing = false, onProbe, showLibrary = true }: ImageSettingsViewProps) {
  const [confirming, setConfirming] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryOpener = useRef<HTMLButtonElement>(null), focusOpener = useRef(false);
  // Close on a failed library load remounts the opener; focus goes back to it so a keyboard user is not left on nothing.
  useEffect(() => { if (!libraryOpen && focusOpener.current) { focusOpener.current = false; libraryOpener.current?.focus(); } }, [libraryOpen]);
  const connectionId = snapshot?.selected?.connectionId ?? snapshot?.catalog?.connectionId ?? "";
  const connection = snapshot?.connections.find(item => item.id === connectionId);
  const catalog = snapshot?.catalog?.connectionId === connectionId ? snapshot.catalog : null;
  const modelId = snapshot?.selected?.connectionId === connectionId ? snapshot.selected.model : "";
  const model = catalog?.models.find(item => item.id === modelId);
  const capability = model ? imageModelCapability(model) : null;
  const usable = Boolean(model?.generate && !model.disabledReason);

  const switchClass = showLibrary ? focus : `settings-switch ${focus}`;
  const allow = snapshot && <Switch data-setting-control="image-settings-heading"
    aria-labelledby={showLibrary ? "image-settings-allow" : undefined} aria-label={showLibrary ? undefined : sw("settings.lookc.tools.allowImages")}
    checked={snapshot.enabled} disabled={Boolean(busy) || (!snapshot.enabled && !usable)}
    onClick={() => onChange({ enabled: !snapshot.enabled })} className={switchClass} />;
  const selectClass = showLibrary ? "mt-1.5 w-full" : "max-w-[min(100%,19rem)]";
  const connectionSelect = <Select label={sw("imageSettings.connectionAria")} value={connectionId} disabled={!snapshot || Boolean(busy)} onChange={event => onChange({ connectionId: event.target.value })} className={selectClass}>
    <option value="" disabled>{sw("imageSettings.chooseConnection")}</option>
    {snapshot?.connections.map(item => <option key={item.id} value={item.id}>{item.provider === "flux" ? `${item.label} · ${t("modelPicker.fluxCredit")}` : item.label}</option>)}
  </Select>;
  const modelSelect = <Select label={sw("imageSettings.model")} value={modelId} disabled={!catalog || Boolean(busy)} onChange={event => onChange({ connectionId, model: event.target.value })} className={selectClass}>
    <option value="" disabled>{sw("imageSettings.chooseModel")}</option>
    {modelId && !model && <option value={modelId} disabled>{sw("imageSettings.modelUnavailable", { model: fluxImageModelLabel(modelId) ?? modelId })}</option>}
    {catalog && <OrderedModelOptions rows={orderModels(catalog.models.filter(item => !item.ending || item.id === modelId))} label={item => imageModelOptionLabel(item, catalog.defaultModel)} disabled={item => !item.generate || Boolean(item.disabledReason)} />}
  </Select>;
  return <section aria-labelledby="image-settings-title" className={showLibrary ? "min-w-0 rounded-xl border border-hairline/40 bg-card p-4" : "min-w-0 pb-4 [&>.rounded-lg]:mx-4 [&>p]:mx-4"}>
    <h3 id="image-settings-title" className={showLibrary ? "text-[14px] font-medium text-ink" : "sr-only"}>{sw("imageSettings.heading")}</h3>
    {showLibrary ? <>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.intro")}</p>
      {snapshot && <div className="mt-3 flex min-h-11 items-center justify-between gap-3 text-[13px] text-ink">
        <span id="image-settings-allow">{sw("imageSettings.allow")}</span>{allow}
      </div>}
    </> : <SetRow title={sw("settings.lookc.tools.allowImages")} actions={allow} />}
    {snapshot?.connections.length === 0 ? <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.noConnections")}</p> : <>
      {showLibrary ? <>
        <label className="mt-3 block text-[13px] text-ink">{sw("imageSettings.connection")}{connectionSelect}</label>
        <label className="mt-3 block text-[13px] text-ink">{sw("imageSettings.model")}{modelSelect}</label>
      </> : <div className="divide-y divide-hairline/40 border-y border-hairline/40">
        <SetRow title={sw("settings.lookc.tools.imagesWith")} actions={connectionSelect} />
        <SetRow title={sw("imageSettings.model")} actions={modelSelect} />
      </div>}
      {snapshot?.modelNotice && <p role="status" className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{snapshot.modelNotice}</p>}
      {snapshot?.catalogError && <p role="alert" className="mt-2 text-[12px] text-danger">{snapshot.catalogError}</p>}
      {catalog?.provider === "xai" && !modelId && <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.xaiNoDefault")}</p>}
      {model && capability && <p data-image-capability={capability.kind} className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{capability.sentences.join(" ")}</p>}
      {model && usable && model.capabilities && <p data-image-limits className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{imageModelLimits(model.capabilities, catalog?.provider === "flux" ? catalog.capabilitySource : undefined)}</p>}
      {model && <p data-image-check={model.availability} className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{imageModelCheckLines(model).join(" ")}</p>}
      {model && usable && onProbe && (confirming ? <div className="mt-2 rounded-lg border border-hairline/40 p-2">
        <p className="text-[12px] leading-relaxed text-ink">{sw("imageSettings.check.confirm")}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" disabled={probing || Boolean(busy)} onClick={() => { setConfirming(false); onProbe(connectionId, model.id); }} className={`min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`}>{sw("imageSettings.check.confirmButton")}</button>
          <button type="button" onClick={() => setConfirming(false)} className={`min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink ${focus}`}>{sw("imageSettings.check.cancel")}</button>
        </div>
      </div> : <button type="button" disabled={probing || Boolean(busy)} onClick={() => setConfirming(true)} className={`mt-2 min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`}>{probing ? sw("imageSettings.check.running") : sw("imageSettings.check.now")}</button>)}
      {snapshot && onProbe && <InAdvanced part="webSearch.daily-check"><div tabIndex={-1} className="rounded-xl bg-card p-4 outline-none"><div className="flex min-h-11 items-center justify-between gap-3 text-[13px] text-ink">
        <span id="image-settings-daily">{sw("imageSettings.check.daily")}<span className="block text-[12px] text-ink-secondary">{sw("imageSettings.check.dailyNote")}</span></span>
        <Switch data-setting-control="image-daily-check-heading" aria-labelledby="image-settings-daily" checked={snapshot.dailyProbe === true} disabled={Boolean(busy)} onClick={() => onChange({ dailyProbe: snapshot.dailyProbe !== true })} className={switchClass} />
      </div></div></InAdvanced>}
      {catalog && !usable && <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.chooseAvailable")}</p>}
      {connection && <p className="mt-3 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.usesConnection", { label: connection.label })}</p>}
    </>}
    <p className="mt-3 text-[12px] leading-relaxed text-ink-secondary">{sw("imageSettings.oneRequest")}</p>
    {onProbe && showLibrary && (libraryOpen ? <LazyBoundary inline onRetry={Library.retry} onDismiss={() => { focusOpener.current = true; setLibraryOpen(false); }}>
      <Suspense fallback={<p role="status" className="mt-3 text-[12px] text-ink-secondary">{sw("imageLibrary.busy")}</p>}><Library.Component /></Suspense>
    </LazyBoundary> : <button ref={libraryOpener} type="button" onClick={() => setLibraryOpen(true)} className={`mt-3 block min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink ${focus}`}>{sw("imageSettings.library.open")}</button>)}
    <button type="button" onClick={onRefresh} disabled={Boolean(busy)} className={`mt-3 min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`}>{busy === "load" ? sw("imageSettings.loading") : t("imageSettings.refresh")}</button>
    {busy === "save" && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{sw("imageSettings.saving")}</p>}
    {notice && <p role="status" className="mt-2 text-[12px] text-success">{notice}</p>}
    {error && <p role="alert" className="mt-2 break-words text-[12px] text-danger">{error} {sw("imageSettings.errorHint")}</p>}
  </section>;
}
