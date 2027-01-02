import "@/lib/face-g6a-words";
import { useEffect, useMemo, useRef, useState } from "react";
import { HELD_COPY, heldActions, isHeldReason } from "../../shared/event-results";
import {
  Check,
  ChevronDown,
  Cloud,
  Copy,
  ExternalLink,
  Laptop,
  Pause,
  Play,
  Plus,
  RotateCw,
  Send,
  Trash2,
  Webhook,
  X,
} from "lucide-react";

import { LayerSurface } from "./LayerSurface";
import { useCalendarLayer } from "./CalendarLayer";
import { BotAvatar } from "@/components/Avatar";
import { t } from "@/lib/i18n";
import { Badge, type Tone } from "./ui/Badge";
import { Button, IconButton, useButtonAction } from "./ui/Button";
import { Card } from "./ui/Card";
import { EmptyState } from "./ui/EmptyState";
import { Field, TextArea } from "./ui/Field";
import { FormRow } from "./ui/FormRow";
import { Notice } from "./ui/Notice";
import { PageArea } from "./ui/PageArea";
import { RadioRows } from "./ui/RadioRow";
import { Lead, Row, Rows } from "./ui/Row";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import type { RoutineRun, RoutineRunOn } from "@/lib/routines";
import {
  loadWebhookCredentials,
  removeWebhookCredential,
  saveWebhookCredential,
  webhookCredentialStore,
} from "@/lib/webhook-credentials";
import { WEBHOOK_DEFAULT_MAX_PENDING_RUNS, WEBHOOK_MAX_PENDING_RUNS_LIMIT, webhookActivationDefaults, webhookMaxPendingRunsInput, type WebhookAttempt, type WebhookCredential, type WebhookTrigger, type WebhookTriggerInput } from "@/lib/webhooks";
import { sentenceRoutineBot } from "./routines/NewRoutineSheet";
import { api, useStore, type Bot } from "@/state/store";
import { copyTextOrThrow } from "@/lib/copy-text";
import { webhookEventData } from "@/lib/webhook-message";

// F2 (1.0.4): new Cloud VM webhooks wait for Cloud approvals; a saved one keeps its record and can move to this computer.
const REQUEST = '{"task":"Check the failed build"}';

function relativeTime(at?: number) {
  if (!at) return "Never";
  const elapsed = Math.max(0, Date.now() - at);
  if (elapsed < 60_000) return "Just now";
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}m ago`;
  if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / 3_600_000)}h ago`;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}

function deliverySummary(run: RoutineRun) {
  // Event name from the metadata half only: the payload below it is the sender's text.
  const event = webhookEventData(run.prompt ?? "");
  const eventName = event?.metadata.match(/^Event: (.+)$/m)?.[1]?.trim() || "Webhook event";
  const payload = (event?.payload ?? "").replace(/\s+/g, " ").trim();
  return { eventName, preview: payload.slice(0, 240) };
}

function suggestedName(prompt: string, bot?: Bot) {
  const first = prompt.trim().split(/[.!?\n]/)[0]?.trim().slice(0, 60);
  return first || `${bot?.name ?? "Bot"} webhook`;
}

function statusFor(webhook: WebhookTrigger): { label: string; tone?: Tone } {
  if (webhook.verificationPending) return { label: t("ux.face-g6a.hooks.test"), tone: "warn" };
  if (webhook.verifiedAt && !webhook.enabled) return { label: t("ux.face-g6a.hooks.ready"), tone: "warn" };
  if (webhook.enabled) return { label: t("ux.face-g6a.hooks.active"), tone: "ok" };
  return { label: t("ux.face-g6a.hooks.paused") };
}

function outcomeTone(outcome: WebhookAttempt["outcome"], run?: RoutineRun): Tone | undefined {
  if (outcome === "rejected" || run?.status === "failed" || run?.status === "missed") return "bad";
  if (run && ["queued", "running", "waiting", "needs-you"].includes(run.status)) return "warn";
  if (run?.status === "completed" || outcome === "captured" || outcome === "accepted") return "ok";
}

function outcomeLabel(outcome: WebhookAttempt["outcome"], run?: RoutineRun) {
  if (run) return run.status === "waiting" || run.status === "needs-you" ? "Needs you" : run.status[0]!.toUpperCase() + run.status.slice(1);
  if (outcome === "captured") return "Test received";
  if (outcome === "duplicate") return "Duplicate";
  if (outcome === "ignored") return "Ignored";
  if (outcome === "rejected") return "Rejected";
  return "Accepted";
}

function terminalCommand(credential: WebhookCredential) {
  return `curl -sS '${credential.url}' --json '{"task":"A customer wrote: This app saved me hours. Write a short thank-you reply."}'`;
}

function WebhookEditor({ webhook, bots, onClose, onCredential }: { webhook?: WebhookTrigger; bots: Bot[]; onClose: () => void; onCredential: (credential: WebhookCredential, webhookId: string) => void }) {
  const { state, dispatch } = useStore();
  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(modalRef, "webhook-editor", onClose, undefined, "button");
  const [botId, setBotId] = useState(webhook?.botId ?? sentenceRoutineBot(bots, state.selectedId)?.id ?? "");
  const [name, setName] = useState(webhook?.name ?? "");
  const [prompt, setPrompt] = useState(webhook?.prompt ?? "");
  const [runOn, setRunOn] = useState<RoutineRunOn>(webhook?.runOn ?? "ember");
  const [eventTypes, setEventTypes] = useState((webhook?.eventTypes ?? []).join(", "));
  const [maxPendingRuns, setMaxPendingRuns] = useState(webhook?.maxPendingRuns?.toString() ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const save = async () => {
    const bot = bots.find((candidate) => candidate.id === botId);
    const pendingLimit = webhookMaxPendingRunsInput(maxPendingRuns);
    if (pendingLimit === undefined) {
      setError(`Unfinished tasks at once must be a whole number from 1 to ${WEBHOOK_MAX_PENDING_RUNS_LIMIT}.`);
      return;
    }
    const input: WebhookTriggerInput = { name: name.trim() || suggestedName(prompt, bot), prompt: prompt.trim(), botId, runOn, ...webhookActivationDefaults(webhook), eventTypes: eventTypes.split(",").map((value) => value.trim()).filter(Boolean), maxPendingRuns: pendingLimit };
    setSaving(true);
    setError("");
    try {
      const response = await api(webhook ? `/api/webhooks/${webhook.id}` : "/api/webhooks", { method: webhook ? "PATCH" : "POST", body: JSON.stringify(input) });
      dispatch({ type: "webhookPatched", webhook: response.webhook });
      onClose();
      if (response.credential) onCredential(response.credential, response.webhook.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const copy = useButtonAction(() => copyTextOrThrow(REQUEST), {
    working: t("ux.face-g6a.hooks.copy"), done: t("ux.face-g6a.hooks.copied"), failed: t("memoryPage.didNotWork"),
  });
  const optional = (label: string) => <span className="lk-meta">{label} · {t("ux.face-g6a.hooks.optional")}</span>;
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh-inset)] items-center justify-center bg-black/50 min-[520px]:p-6" onMouseDown={event => event.target === event.currentTarget && onClose()}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="webhook-editor-title"
        className={`${BOX_FRAME} lk-dialog max-h-full w-full max-w-[560px] max-[520px]:h-full`}>
        <BoxHead className="lk-dialog-head">
          <h2 id="webhook-editor-title" className="lk-dialog-title">{webhook ? t("ux.face-g6a.hooks.edit") : t("ux.face-g6a.hooks.new")}</h2>
          <IconButton icon={X} name={t("projects.dialog.close")} onClick={onClose} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <div className="space-y-4">
            <p className="text-ink-secondary">{t("ux.face-g6a.hooks.intro")}</p>
            <div className="space-y-1">
              <p className="lk-meta">{t("ux.face-g6a.hooks.who")}</p>
              <Card><RadioRows label={t("ux.face-g6a.hooks.who")} value={botId} onPick={setBotId} options={bots.map(bot => ({
                value: bot.id, title: bot.name, lead: <BotAvatar bot={bot} state={botId === bot.id ? "happy" : "idle"} size={28} animated={false} />,
              }))} /></Card>
            </div>
            <div className="space-y-1">
              <label className="lk-meta" htmlFor="hook-request">{t("ux.face-g6a.hooks.request")}</label>
              <div className="lk-field">
                <input id="hook-request" readOnly value={REQUEST} onFocus={event => event.target.select()} />
                <IconButton name={t("ux.face-g6a.hooks.copy")} icon={Copy} action={copy} />
              </div>
              <p className="lk-meta">{t("ux.face-g6a.hooks.help")}</p>
              {copy.error && <p role="alert">{copy.error}</p>}
            </div>
            <details className="group border-t border-[var(--lk-line-soft)]" open={Boolean(webhook)}>
              <summary className="flex min-h-11 cursor-pointer items-center justify-between font-medium">{t("ux.face-g6a.hooks.options")}<ChevronDown className="lk-ico group-open:rotate-180" /></summary>
              <div className="space-y-3">
                <div>{optional(t("ux.face-g6a.hooks.name"))}<Field label={t("ux.face-g6a.hooks.name")} value={name} onChange={event => setName(event.target.value)} placeholder={suggestedName(prompt, bots.find(bot => bot.id === botId))} /></div>
                <div>{optional(t("ux.face-g6a.hooks.instructions"))}<TextArea label={t("ux.face-g6a.hooks.instructions")} value={prompt} onChange={event => setPrompt(event.target.value)} rows={3} placeholder={t("ux.face-g6a.hooks.example")} />
                  <p className="lk-meta">{t("ux.face-g6a.hooks.instructionHint")}</p></div>
                <div>
                  <p className="lk-meta">{t("ux.face-g6a.hooks.runOn")}</p>
                  <RadioRows<RoutineRunOn> label={t("ux.face-g6a.hooks.runOn")} value={runOn} onPick={setRunOn} options={[
                    { value: "ember", title: t("ux.face-g6a.hooks.computer"), lead: <Laptop className="lk-ico" /> },
                    { value: "cloud", title: t("ux.face-g6a.hooks.cloud"), lead: <Cloud className="lk-ico" />, off: runOn !== "cloud" },
                  ]} />
                  <p className="lk-meta">{runOn === "cloud" ? t("ux.face-g6a.hooks.saved") : t("ux.face-g6a.hooks.wait")}</p>
                </div>
                <div>{optional(t("ux.face-g6a.hooks.types"))}<Field label={t("ux.face-g6a.hooks.types")} value={eventTypes} onChange={event => setEventTypes(event.target.value)} placeholder="push, workflow_run" />
                  <p className="lk-meta">{t("ux.face-g6a.hooks.typesHelp")}</p></div>
                <div>{optional(t("ux.face-g6a.hooks.limit"))}<Field label={t("ux.face-g6a.hooks.limit")} type="number" inputMode="numeric" min={1} max={WEBHOOK_MAX_PENDING_RUNS_LIMIT} step={1} value={maxPendingRuns} onChange={event => setMaxPendingRuns(event.target.value)} placeholder={String(WEBHOOK_DEFAULT_MAX_PENDING_RUNS)} />
                  <p className="lk-meta">{t("ux.face-g6a.hooks.limitHelp", { count: WEBHOOK_DEFAULT_MAX_PENDING_RUNS })}</p></div>
              </div>
            </details>
            {error && <div role="alert"><Notice title={error} tone="bad" /></div>}
          </div>
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <Button kind="quiet" onClick={onClose}>{t("projects.common.cancel")}</Button>
          <Button kind="primary" disabled={saving || !botId} onClick={() => void save()}>{webhook ? t("ux.face-g6a.hooks.save") : t("ux.face-g6a.hooks.create")}</Button>
        </BoxFoot>
      </div>
    </div>
  </LayerSurface>;
}

interface ActivityItem { id: string; at: number; outcome: WebhookAttempt["outcome"]; eventName: string; preview: string; reason?: string; run?: RoutineRun }

export function WebhooksPanel({ bots }: { bots: Bot[] }) {
  const { state, dispatch } = useStore();
  const [editor, setEditor] = useState<WebhookTrigger | "new" | null>(null);
  const [credentials, setCredentials] = useState<Record<string, WebhookCredential>>(() =>
    loadWebhookCredentials(webhookCredentialStore()),
  );
  const [selectedId, setSelectedId] = useState<string | null>(state.webhooks[0]?.id ?? null);
  const [advanced, setAdvanced] = useState(false);
  const [tab, setTab] = useState<"setup" | "activity">("setup");
  const [working, setWorking] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const runById = useMemo(() => new Map(state.routineRuns.map((run) => [run.id, run])), [state.routineRuns]);

  useEffect(() => {
    if (!state.webhooks.length) setSelectedId(null);
    else if (selectedId && !state.webhooks.some((webhook) => webhook.id === selectedId)) setSelectedId(state.webhooks[0]!.id);
  }, [selectedId, state.webhooks]);

  const selected = state.webhooks.find((webhook) => webhook.id === selectedId) ?? null;
  const selectedBot = selected ? bots.find((bot) => bot.id === selected.botId) : undefined;
  const heldRun = selected ? state.routineRuns.filter(run => run.webhookId === selected.id && run.eventResult?.state === "held")
    .sort((a, b) => (b.finishedAt ?? b.scheduledFor) - (a.finishedAt ?? a.scheduledFor))[0] : undefined;
  const reason = heldRun?.eventResult?.reason;
  const attemptsByRun = useMemo(() => new Set(state.webhookAttempts.map((attempt) => attempt.runId).filter(Boolean)), [state.webhookAttempts]);
  const activity = useMemo<ActivityItem[]>(() => {
    if (!selected) return [];
    const attempts = state.webhookAttempts
      .filter((attempt) => attempt.webhookId === selected.id)
      .map((attempt) => ({
        id: attempt.id,
        at: attempt.receivedAt,
        outcome: attempt.outcome,
        eventName: attempt.eventName || (attempt.outcome === "rejected" ? "Rejected request" : "Webhook event"),
        preview: attempt.preview || "",
        reason: attempt.reason,
        run: attempt.runId ? runById.get(attempt.runId) : undefined,
      }));
    const legacy = state.routineRuns
      .filter((run) => run.webhookId === selected.id && !attemptsByRun.has(run.id))
      .map((run) => {
        const summary = deliverySummary(run);
        return { id: run.id, at: run.scheduledFor, outcome: "accepted" as const, eventName: summary.eventName, preview: summary.preview, run };
      });
    return [...attempts, ...legacy].sort((a, b) => b.at - a.at).slice(0, 30);
  }, [attemptsByRun, runById, selected, state.routineRuns, state.webhookAttempts]);

  const invoke = async (webhook: WebhookTrigger, action: "toggle" | "delete") => {
    setWorking(`${webhook.id}:${action}`);
    setError("");
    try {
      if (action === "delete") {
        if (!window.confirm(`Delete “${webhook.name}”? Existing task history will stay available.`)) return;
        await api(`/api/webhooks/${webhook.id}`, { method: "DELETE" });
        dispatch({ type: "webhookDeleted", webhookId: webhook.id });
        removeWebhookCredential(webhookCredentialStore(), webhook.id);
        setCredentials((current) => {
          const next = { ...current };
          delete next[webhook.id];
          return next;
        });
      } else {
        const enabling = !webhook.enabled;
        if (enabling && webhook.verificationPending) throw new Error("Send a request before turning this webhook on");
        const response = await api(`/api/webhooks/${webhook.id}`, { method: "PATCH", body: JSON.stringify({ enabled: enabling, verificationPending: false }) });
        dispatch({ type: "webhookPatched", webhook: response.webhook });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };

  const recreate = async (webhookId: string) => {
    setWorking(`${webhookId}:recreate`);
    setError("");
    try {
      await api(`/api/webhooks/${encodeURIComponent(webhookId)}/results/recreate`, { method: "POST" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };

  const createAndCopyCommand = async (webhook: WebhookTrigger, replace = false) => {
    if (replace && !window.confirm("Replace this private URL? Every previously copied command will stop working.")) return;
    setWorking(`${webhook.id}:command`);
    setError("");
    try {
      let credential = replace ? undefined : credentials[webhook.id];
      if (!credential) {
        const response = await api(`/api/webhooks/${webhook.id}/rotate`, { method: "POST" });
        credential = response.credential;
        dispatch({ type: "webhookPatched", webhook: response.webhook });
        setCredentials((current) => ({ ...current, [webhook.id]: credential! }));
        saveWebhookCredential(webhookCredentialStore(), webhook.id, credential!);
      }
      if (!credential) throw new Error("Could not create a terminal command");
      await copyTextOrThrow(terminalCommand(credential));
      setCopiedId(webhook.id);
      setTimeout(() => setCopiedId((current) => current === webhook.id ? null : current), 1_800);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(null);
    }
  };

  const ingress = state.webhookIngress;
  const credential = selected ? credentials[selected.id] : undefined;
  const command = credential ? terminalCommand(credential) : "";

  const details = selected && <>
    {selected.runOn === "cloud" && <Notice title={t("ux.face-g6a.hooks.saved")} />}
    {isHeldReason(reason) && <Notice tone="warn" title={HELD_COPY[reason]} action={heldActions(reason).map(action =>
      <Button key={action} disabled={Boolean(working)} onClick={() => void recreate(selected.id)}>{action}</Button>)} />}
    <dl>
      <FormRow readOnly label={t("ux.face-g6a.hooks.recipient")}>{selectedBot?.name ?? t("ux.face-g6a.hooks.deleted")}</FormRow>
      <FormRow readOnly label={t("ux.face-g6a.hooks.location")}>{selected.runOn === "cloud" ? t("ux.face-g6a.hooks.cloud") : t("ux.face-g6a.hooks.computer")}</FormRow>
    </dl>
    <div className="flex flex-wrap gap-2">
      {!selected.verificationPending && <Button disabled={Boolean(working)} icon={selected.enabled ? Pause : Play} onClick={() => void invoke(selected, "toggle")}>
        {selected.enabled ? t("ux.face-g6a.hooks.pause") : t("ux.face-g6a.hooks.enable")}
      </Button>}
      <Button kind="danger" icon={Trash2} disabled={Boolean(working)} onClick={() => void invoke(selected, "delete")}>{t("ux.face-g6a.hooks.delete")}</Button>
    </div>
    <Rows>
      <Row title={t("ux.face-g6a.hooks.settings")} onOpen={() => setEditor(selected)} />
      <Row title={t("ux.face-g6a.hooks.setup")} expanded={tab === "setup"} onOpen={() => setTab(tab === "setup" ? "activity" : "setup")}>
        {tab === "setup" && <div className="space-y-2 break-words">
          <h4 className="font-medium">{t("ux.face-g6a.hooks.send")}</h4>
          <p className="lk-meta">{t("ux.face-g6a.hooks.command", { bot: selectedBot?.name ?? t("ux.face-g6a.hooks.deleted") })}</p>
          {credential ? <>
            <div className="flex flex-wrap items-center gap-2">
              <span>Terminal</span>
              <Button icon={copiedId === selected.id ? Check : Copy} onClick={() => void createAndCopyCommand(selected)}>{copiedId === selected.id ? t("ux.face-g6a.hooks.copied") : t("ux.face-g6a.hooks.copyCommand")}</Button>
              <IconButton icon={RotateCw} name={t("ux.face-g6a.hooks.rotate")} onClick={() => void createAndCopyCommand(selected, true)} />
            </div>
            <pre className="select-all whitespace-pre-wrap break-all">{command}</pre>
          </> : <>
            <p className="lk-meta">{t("ux.face-g6a.hooks.private")}</p>
            <Button icon={RotateCw} disabled={Boolean(working) || !ingress?.available} onClick={() => void createAndCopyCommand(selected)}>{t("ux.face-g6a.hooks.generate")}</Button>
          </>}
          <p className="lk-meta">{t("ux.face-g6a.hooks.local")}</p>
          {selected.verificationSample && !selected.enabled && <Notice tone="ok" title={t("ux.face-g6a.hooks.received")} text={selected.verificationSample.preview || t("ux.face-g6a.hooks.blank")}
            action={<Button disabled={Boolean(working)} onClick={() => void invoke(selected, "toggle")}>{t("mcp.row.turnOn")}</Button>} />}
          <button type="button" className="flex min-h-11 w-full items-center justify-between" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
            {t("ux.face-g6a.hooks.advanced")}<ChevronDown className={advanced ? "lk-ico rotate-180" : "lk-ico"} />
          </button>
          {advanced && <dl>
              <FormRow readOnly label={t("ux.face-g6a.hooks.instructions")}>{selected.prompt || t("ux.face-g6a.hooks.default")}</FormRow>
              <FormRow readOnly label={t("ux.face-g6a.hooks.accepted")}>{selected.eventTypes?.join(", ") || t("ux.face-g6a.hooks.all")}</FormRow>
              <FormRow readOnly label={t("ux.face-g6a.hooks.limit")}>{selected.maxPendingRuns ?? WEBHOOK_DEFAULT_MAX_PENDING_RUNS}. {t("ux.face-g6a.hooks.more")}</FormRow>
          </dl>}
        </div>}
      </Row>
      <Row title={t("ux.face-g6a.hooks.deliveries")} trail={activity.length || undefined} expanded={tab === "activity"} onOpen={() => setTab(tab === "activity" ? "setup" : "activity")}>
        {tab === "activity" && <>
          <p className="lk-meta">{t("ux.face-g6a.hooks.updates")}</p>
          {activity.length === 0 ? <p>{t("ux.face-g6a.hooks.none")}</p> : <Rows>{activity.map(item =>
            <Row key={item.id} wrap title={item.eventName} meta={relativeTime(item.at)}
              trail={<Badge tone={outcomeTone(item.outcome, item.run)}>{outcomeLabel(item.outcome, item.run)}</Badge>}>
              <p className="lk-meta break-words">{item.reason || item.preview || t("ux.face-g6a.hooks.blank")}</p>
              {item.run?.threadId && selectedBot && <Button icon={ExternalLink} onClick={() => {
                dispatch({ type: "select", id: selectedBot.id });
                dispatch({ type: "switchTask", botId: selectedBot.id, threadId: item.run!.threadId! });
              }}>{t("ux.face-g6a.hooks.chat")}</Button>}
            </Row>)}</Rows>}
        </>}
      </Row>
    </Rows>
  </>;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <PageArea narrow>
        <header className="lk-page-head flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2"><h1 className="lk-page-title">{t("ux.face-g6a.hooks.title")}</h1><Badge>{t("ux.face-g6a.hooks.beta")}</Badge></div>
            <p className="lk-meta">{t("ux.face-g6a.hooks.lead")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Badge tone={ingress?.available ? "ok" : "warn"}>{ingress?.available ? t("ux.face-g6a.hooks.running") : t("ux.face-g6a.hooks.stopped")}</Badge>
            <Button kind="primary" icon={Plus} onClick={() => setEditor("new")} disabled={bots.length === 0}>{t("ux.face-g6a.hooks.new")}</Button>
          </div>
        </header>
        {!ingress?.available && ingress?.error && <Notice tone="warn" title={ingress.error} />}
        {error && <div role="alert"><Notice tone="bad" title={error} /></div>}
        {!bots.length && <p className="lk-meta">{t("ux.face-g6a.hooks.noBot")}</p>}
        {state.webhooks.length === 0 ? <Card><EmptyState icon={Send} title={t("ux.face-g6a.hooks.empty")} text={t("ux.face-g6a.hooks.explain")} /></Card> :
          <Card title={t("ux.face-g6a.hooks.yours")} count={state.webhooks.length}>
            <Rows>{state.webhooks.map(webhook => {
              const bot = bots.find(candidate => candidate.id === webhook.botId);
              const status = statusFor(webhook);
              const open = webhook.id === selectedId;
              return <Row key={webhook.id} title={webhook.name} expanded={open}
                meta={`${bot?.name ?? t("ux.face-g6a.hooks.deleted")} · ${webhook.runOn === "cloud" ? t("ux.face-g6a.hooks.cloud") : t("ux.face-g6a.hooks.computer")}`}
                lead={bot ? <BotAvatar bot={bot} state={webhook.enabled ? "idle" : "sleeping"} size={28} animated={false} label={bot.name} /> : <Lead icon={Webhook} />}
                trail={<Badge tone={status.tone}>{status.label}</Badge>}
                onOpen={() => { setSelectedId(open ? null : webhook.id); setAdvanced(false); setTab("setup"); setError(""); }}>
                {open && details}
              </Row>;
            })}</Rows>
          </Card>}
      </PageArea>
      {editor && <WebhookEditor webhook={editor === "new" ? undefined : editor} bots={bots} onClose={() => setEditor(null)} onCredential={(newCredential, webhookId) => { saveWebhookCredential(webhookCredentialStore(), webhookId, newCredential); setCredentials((current) => ({ ...current, [webhookId]: newCredential })); setSelectedId(webhookId); setTab("setup"); }} />}
    </div>
  );
}
