// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "New Bot" and "New Team": one box each. Say what it should do and the
// best templates come up; or browse one topic at a time; or start blank.
// Clicking a template shows what it comes with before anything is made.
import "@/lib/face-g1a-words";
import { draftAllowed, keptOwnerAccount } from "@/lib/drafts";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { enterSaves } from "@/lib/composer-enter";
import { cn } from "@/lib/cn";
import { HIRE_NAME_MAX, HIRE_SENTENCE_MAX, hireProfile, hireReady, suggestHireName } from "@/lib/hire-defaults";
import { botRole } from "@/lib/bot-role";
import { levelName } from "@/lib/fold-words";
import { permissionModeOf } from "@/lib/permission-mode";
import { useDesktopSurface } from "@/lib/use-surface";
import { failureText } from "./FirstRunChrome";
import { Button, IconButton } from "./ui/Button";
import { Card, CardSubhead } from "./ui/Card";
import { Checkbox } from "./ui/Checkbox";
import { Chip } from "./ui/Chip";
import { Field } from "./ui/Field";
import { Lead, Row, Rows } from "./ui/Row";
import "./ui/look-more.css";
import { BookOpen, Bot as BotIcon, ChevronLeft, FolderOpen, Pencil, Search, Users, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LibraryArt } from "./LibraryArt";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

import { teamImportPreview, type PendingTeamImport } from "@/lib/team-import";
import type { Routine } from "@/lib/routines";
import { api, roomAnswer, useStore, type Bot, type Group, type InstanceInfo } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { retryableLazy } from "./LazyBoundary";
import type { TeamImportResult } from "./TeamLibraryPanel";
import { localeCode, t } from "@/lib/i18n";
import { ImportGuardFindings, guardBlockedNote, guardScanFromError, type GuardScan } from "./ImportGuardFindings";
import { ImportScanProgress } from "./ImportScanProgress";
import { isCheckStopped, useImportScan, withScanId } from "@/lib/importScan";

// Import from Hermes loads on first use; most people never open it.
const HermesImport = retryableLazy(() => import("./HermesImport")).Component;

/** Import from Hermes is offered only where the Hermes CLI is found. */
export function hermesDetected(instances: ReadonlyArray<Pick<InstanceInfo, "driverKind" | "snapshot">>): boolean {
  return instances.some((instance) => instance.driverKind === "hermesAgent" && instance.snapshot.state === "available");
}

export type TemplateKind = "bot" | "team";

export interface TemplateEntry {
  slug: string;
  name: string;
  summary: string;
  category: string;
  members: number;
  skills: string[];
  package?: string;
  requires?: { apps: string[] };
}

/** Templates of one kind: a bot template has one member, a team more. */
export function templatesOfKind(entries: TemplateEntry[], kind: TemplateKind): TemplateEntry[] {
  return entries.filter((entry) => (kind === "bot" ? entry.members === 1 : entry.members > 1));
}

/** Topics with how many templates each has, biggest first. */
export function templateTopics(entries: TemplateEntry[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const entry of entries) if (entry.category) counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** Whether the owner already made something from this template. */
export function alreadyHave(entry: TemplateEntry, bots: Array<Pick<Bot, "name" | "installedPackage" | "hidden">>): boolean {
  return bots.some((bot) => !bot.hidden && ((entry.package && bot.installedPackage?.id === entry.package) || (entry.members === 1 && bot.name.trim().toLowerCase() === entry.name.trim().toLowerCase())));
}

const STOP = new Set("a an and are as at be by can do for from get has have help i in into is it its me my of on or our so that the their them then this to up us use want we what when with you your".split(" "));
/** The words of a request that carry meaning, cut to a stem ("invoices",
 *  "invoicing" -> "invoi"). */
export function contentStems(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2 && !STOP.has(word)).map((word) => word.slice(0, 5)))];
}

/** The ranked templates that really match: with three or more meaningful
 *  words typed, a template has to share at least two of them, one of them in
 *  its own name, summary or topic (the search engine alone counts any one
 *  shared word, so "follow up with clients" brought up templates about
 *  nothing of the kind). */
export function relevantMatches(ranked: TemplateEntry[], query: string): TemplateEntry[] {
  const wanted = contentStems(query);
  const need = wanted.length >= 3 ? 2 : 1;
  return ranked.filter((entry) => {
    // One of the shared words must be in what the template says it is for,
    // not only in the name of a skill it happens to carry.
    const purpose = new Set(contentStems(`${entry.name} ${entry.summary} ${entry.category}`));
    const skills = new Set(contentStems(entry.skills.map((path) => path.split("/").filter(Boolean).at(-2) ?? "").join(" ")));
    const shared = wanted.filter((stem) => purpose.has(stem) || skills.has(stem));
    return shared.length >= need && shared.some((stem) => purpose.has(stem));
  });
}

/** A summary without markdown emphasis. */
export const plainSummary = (text: string) => text.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();

/** The import request for a template. The owner's go-ahead on a warning
 * counts only for the very template whose warning they read: `reviewed` is
 * the manifest the 409 came back for. */
export function templateImportUrl(manifest: unknown, reviewed: unknown, acknowledged: boolean): string {
  return `/api/teams/import?mode=add${acknowledged && reviewed !== undefined && reviewed === manifest ? "&acknowledgeWarnings=1" : ""}`;
}

type Screen = { kind: "choose" } | { kind: "hermes" } | { kind: "preview"; entry: TemplateEntry; preview: PendingTeamImport | null; error: string };

function hireLevel(name: string, level: string) {
  switch (localeCode()) {
    case "es": return `${name} empieza con ${level}. Puedes cambiarlo en los ajustes del bot.`;
    case "fr": return `${name} commence au niveau ${level}. Tu peux le changer dans les réglages du bot.`;
    case "hi": return `${name} की शुरुआत ${level} से होती है। आप इसे बॉट की सेटिंग में बदल सकते हैं।`;
    case "ja": return `${name} は「${level}」で始まります。ボットの設定で変更できます。`;
    case "pt-BR": return `${name} começa com ${level}. Você pode mudar isso nas configurações do bot.`;
    case "zh": return `${name} 的初始级别为“${level}”。你可以在机器人设置中更改。`;
    default: {
      const [before, after] = t("ux.face-g1a.level").split("{level}");
      return <>{before.replaceAll("{name}", () => name)}<strong className="font-medium text-ink">{level}</strong>{after.replaceAll("{name}", () => name)}</>;
    }
  }
}

interface CreationProps {
  kind: TemplateKind;
  onClose(): void;
  onBlank(): void;
  onOpenFile(): void;
  onCreated(result: TeamImportResult): void;
}

export function NewFromTemplateDialog({ layerLifecycle, ...props }: CreationProps & { layerLifecycle?: LoadedLayerProps }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "new-from-template-dialog", kind: "dialog", initialFocus: "#hire-bot-job", onEscape: props.onClose, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  // The phone drawer is translated. Keep the sheet in the visual viewport.
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 in-[[data-skin=light]]:bg-black/30" onMouseDown={(event) => event.target === event.currentTarget && props.onClose()}>
    <CreationWindow {...props} dialogRef={dialogRef} className="max-h-[min(720px,calc(var(--vvh,100dvh)-32px))] w-[min(640px,calc(100vw-32px))] max-md:h-[var(--vvh,100dvh)] max-md:max-h-none max-md:w-full max-md:rounded-none max-md:border-x-0" />
  </div></LayerSurface>;
}

function Divider({ children }: { children: string }) {
  return <h3 className="flex items-center gap-3 text-xs font-semibold text-ink-secondary after:h-px after:flex-1 after:bg-[var(--lk-line-soft)]">{children}</h3>;
}

type WindowProps = CreationProps & { dialogRef: React.RefObject<HTMLDivElement | null>; className: string };
type Brief = { query: string; name: string; at: number };
const briefs = new Map<string, Brief>();

export function CreationWindow(props: WindowProps) {
  const { state } = useStore();
  const account = props.kind === "bot" ? keptOwnerAccount(state.config?.profile) : undefined;
  return <CreationForm key={account} {...props} account={account} />;
}

function CreationForm({ dialogRef, className, kind, onClose, onBlank, onOpenFile, onCreated, account }: WindowProps & { account?: string }) {
  const { state, dispatch } = useStore();
  const [catalog, setCatalog] = useState<TemplateEntry[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saved] = useState(() => {
    const draft = account && briefs.get(account);
    return draft && draftAllowed(account, draft.at) ? draft : undefined;
  });
  const [query, setQuery] = useState(saved?.query ?? "");
  const [topic, setTopic] = useState("");
  const [ranked, setRanked] = useState<string[] | null>(null);
  const [screen, setScreen] = useState<Screen>({ kind: "choose" });
  const [creating, setCreating] = useState(false);
  const check = useImportScan(creating);
  // Closing the dialog ends a check that is still reading the template.
  const closeDialog = useCallback(() => { check.stop(); onClose(); }, [check, onClose]);
  const [error, setError] = useState("");
  // What the import guard found in this template, and the owner's choice.
  const [guard, setGuard] = useState<{ scan: GuardScan; status: number; manifest: unknown } | null>(null);
  // Only the template opened last may fill the preview.
  const opened = useRef(0);
  const [guardAcknowledged, setGuardAcknowledged] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [allMatches, setAllMatches] = useState(false);
  const [showAllTopics, setShowAllTopics] = useState(false);
  const generation = useRef(0);
  const bot = kind === "bot";
  const typed = !!query.trim();
  const owner = useDesktopSurface() === true || Boolean(state.config?.profile?.subject);
  const taken = useMemo(() => state.bots.map(b => b.name), [state.bots]);
  const [name, setName] = useState(() => saved?.name ?? suggestHireName(taken));
  const remember = (job: string, value: string) => {
    if (!account) return;
    if (job) briefs.set(account, { query: job, name: value, at: Date.now() });
    else briefs.delete(account);
  };
  // A completion from a closed window must never clear a newer brief.
  const afterCreation = () => {
    const submitted = account && briefs.get(account);
    return () => { if (account && briefs.get(account) === submitted) briefs.delete(account); };
  };
  const profile = hireProfile(query, name, taken);
  const [pending, setPending] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  // Match the server's birth rule, including the Chief's No limits override.
  const chief = state.bots.find(b => botRole(b) === "chief");
  const chiefMode = chief && permissionModeOf(chief);
  const chosen = state.config?.newBots?.permissionLevel;
  const explicit = chief?.permissionExplicit ?? (chief?.permissionRev ?? 0) > 0;
  const mode = chosen === "no-limits" || chiefMode === "unlimited" ? "unlimited"
    : chosen ?? (chiefMode && (explicit || chief?.autoApprove) ? chiefMode : "full");
  const ready = bot ? hireReady(query) : typed && !chief?.hidden && !!chief?.threadId;
  const submit = () => {
    if (!ready || pending || browsing) return;
    leaveSettingsPage(send);
  };
  const send = () => {
    setPending(true);
    setError("");
    const failed = (cause: unknown) => {
      if (!live.current) return false;
      setPending(false);
      setError(failureText(cause, t(bot ? "ux.l6a.hire.failed" : "ux.face-g1a.failed")));
      return true;
    };
    if (bot) {
      const clear = afterCreation();
      dispatch({ type: "newBot", profile, onSettled: error => {
        if (error === null) clear();
        if (!live.current) return;
        if (error === null) onClose();
        else failed(error);
      } });
    } else if (chief) {
      dispatch({
        type: "send", botId: chief.id, threadId: chief.threadId, noSteer: true,
        text: t("ux.face-g1a.request", { job: query.trim() }),
        onError: failed,
        onReceipt: ({ failure, cancelled }) => {
          if (!live.current || (!failure && !cancelled)) return;
          setPending(false);
          setError(t(cancelled || failure === "removed" ? "ux.face-g1a.cancelled" : "ux.face-g1a.unfinished"));
        },
        onSent: () => {
          if (!live.current) return;
          dispatch({ type: "select", id: chief.id });
          onClose();
        },
      });
    }
  };
  const browse = () => {
    dispatch({ type: "showTeamLibrary", view: bot ? "bots" : "teams" });
    onClose();
  };

  useEffect(() => {
    void (async () => {
      try {
        const response = (await api("/api/team-library/catalog")) as { teams: TemplateEntry[] };
        setCatalog(templatesOfKind(response.teams ?? [], kind));
      } catch (cause) {
        setLoadError(failureText(cause, t("ux.face-g1a.catalogError")));
      }
    })();
  }, [kind]);


  // Best matches: the catalogue's own ranking for the sentence typed.
  useEffect(() => {
    const mine = ++generation.current;
    const words = query.trim();
    if (!words) {
      setRanked(null);
      return;
    }
    const timer = setTimeout(() => void (async () => {
      try {
        const response = (await api(`/api/library/search?${new URLSearchParams({ q: words, limit: "40" })}`)) as { teams: Array<{ slug: string }> };
        if (mine === generation.current) setRanked(response.teams.map((team) => team.slug));
      } catch {
        if (mine === generation.current) setRanked([]);
      }
    })(), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const bySlug = useMemo(() => new Map((catalog ?? []).map((entry) => [entry.slug, entry])), [catalog]);
  const topics = useMemo(() => templateTopics(catalog ?? []), [catalog]);
  const matches = relevantMatches(ranked?.flatMap((slug) => bySlug.get(slug) ?? []) ?? [], query);
  const inTopic = topic ? (catalog ?? []).filter((entry) => entry.category === topic).sort((a, b) => a.name.localeCompare(b.name)) : [];

  const open = async (entry: TemplateEntry) => {
    const mine = ++opened.current;
    setGuard(null); setGuardAcknowledged(false);
    setError("");
    setScreen({ kind: "preview", entry, preview: null, error: "" });
    try {
      const preview = teamImportPreview(await api(`/api/team-library/teams/${encodeURIComponent(entry.slug)}`));
      if (mine !== opened.current) return;
      setGuard(null); setGuardAcknowledged(false);
      setScreen({ kind: "preview", entry, preview, error: "" });
    } catch (cause) {
      if (mine !== opened.current) return;
      setScreen({ kind: "preview", entry, preview: null, error: failureText(cause, t("ux.face-g1a.previewError")) });
    }
  };

  const create = async (entry: TemplateEntry, preview: PendingTeamImport) => {
    const clear = afterCreation();
    setCreating(true);
    setError("");
    setGuard(null);
    try {
      const { scanId, signal } = check.begin();
      const response = (await api(withScanId(templateImportUrl(preview.manifest, guard?.manifest, guardAcknowledged), scanId), { method: "POST", signal, body: JSON.stringify(preview.manifest) })) as {
        bots: Bot[]; groups?: Group[]; routines?: Routine[]; archivedBots?: Bot[]; archived?: TeamImportResult["archived"]; skillErrors?: TeamImportResult["skillErrors"];
      };
      for (const bot of response.archivedBots ?? []) dispatch({ type: "botPatched", ...fromAnswer(bot), bot });
      for (const bot of response.bots) dispatch({ type: "botAdded", ...fromAnswer(bot), bot });
      for (const group of response.groups ?? []) dispatch(roomAnswer(group));
      for (const routine of response.routines ?? []) dispatch({ type: "routinePatched", routine });
      const first = response.bots[0];
      if (first) { clear(); dispatch({ type: "select", id: first.id }); }
      onCreated({
        name: entry.name,
        members: response.bots.length,
        importedBotIds: response.bots.map((bot) => bot.id),
        importedGroupIds: (response.groups ?? []).map((group) => group.id),
        importedRoutineIds: (response.routines ?? []).map((routine) => routine.id),
        archived: response.archived ?? [],
        skillErrors: response.skillErrors ?? [],
      });
    } catch (cause) {
      if (isCheckStopped(cause)) return;
      const refused = guardScanFromError(cause);
      if (refused) { setGuard({ ...refused, manifest: preview.manifest }); setGuardAcknowledged(false); }
      else setError(failureText(cause, t(bot ? "ux.face-g1a.botError" : "ux.face-g1a.teamError")));
      setCreating(false);
    }
  };

  const title = (topic || browsing) && screen.kind === "choose" ? t("ux.face-g1a.libraryTitle") : t(bot ? "nav.newBot" : "ux.face-g1a.team");
  const label = t(bot ? "ux.face-g1a.ask" : "ux.face-g1a.askTeam");
  const blank = t(bot ? "ux.face-g1a.blank" : "ux.face-g1a.pick");
  const topicsLabel = t(bot ? "ux.face-g1a.readyBot" : "ux.face-g1a.readyTeam");
  const results = topic ? inTopic : allMatches ? matches : matches.slice(0, 3);
  const rows = <Rows>{results.map(entry => (
    <Row key={entry.slug} title={entry.name}
      lead={<LibraryArt slug={entry.slug} name={entry.name} team={!bot} size={256} className="size-8" fallback={<Lead icon={bot ? BotIcon : Users} />} />}
      meta={[entry.category, plainSummary(entry.summary)].filter(Boolean).join(" · ")}
      trail={alreadyHave(entry, state.bots) && t("ux.face-g1a.have")}
      onOpen={pending ? undefined : () => void open(entry)}
      actions={<Button className="lk-small min-h-8 max-sm:min-h-11" disabled={pending} onClick={() => void open(entry)}>{t("ux.face-g1a.preview")}</Button>}
    />
  ))}</Rows>;

  return (
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="new-from-template-title" data-hire-bot={bot ? "" : undefined} className={cn(BOX_FRAME, "lk-dialog", className)}>
      <BoxHead className="lk-dialog-head px-5 pt-4">
        <h2 id="new-from-template-title" className="lk-dialog-title">{title}</h2>
        <IconButton icon={X} name={t("ux.l6a.hire.close")} onClick={closeDialog} className="max-md:size-11" />
      </BoxHead>
      <BoxBody className="lk-dialog-body px-5 pb-5">
        {screen.kind === "hermes" ? (
          <Suspense fallback={<p className="text-[12px] text-ink-secondary">Loading…</p>}>
            <HermesImport onBack={() => setScreen({ kind: "choose" })} onDone={onClose} />
          </Suspense>
        ) : screen.kind === "preview" ? (
          <div>
            <Button autoFocus kind="quiet" icon={ChevronLeft} onClick={() => { opened.current++; setScreen({ kind: "choose" }); setError(""); }} disabled={creating}>{t("ux.face-g1a.back")}</Button>
            <LibraryArt slug={screen.entry.slug} name={screen.entry.name} team={screen.entry.members > 1} size={512} className="mt-3 size-36 rounded-2xl" fallback={null} />
            <h3 className="mt-2 text-[16px] font-medium text-ink">{screen.entry.name}</h3>
            <p className="mt-1 text-[13px] leading-relaxed text-ink-secondary">{plainSummary(screen.preview?.description || screen.entry.summary)}</p>
            {screen.error && <div role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{screen.error}</div>}
            {!screen.preview && !screen.error && <p className="mt-3 text-[12px] text-ink-secondary">Loading…</p>}
            {screen.preview && (
              <ul className="mt-3 space-y-1.5 text-[12.5px] text-ink">
                {kind === "team" && <li><span className="text-ink-secondary">Bots: </span>{screen.preview.members.map((member) => member.name).join(", ")}</li>}
                {screen.entry.skills.length > 0 && <li><span className="text-ink-secondary">Comes with </span>{screen.entry.skills.length} {screen.entry.skills.length === 1 ? "skill" : "skills"}</li>}
                {screen.preview.routines > 0 && <li><span className="text-ink-secondary">Routines: </span>{screen.preview.routines}</li>}
                {screen.preview.apps.length > 0 && <li><span className="text-ink-secondary">Needs </span>{screen.preview.apps.map((app) => app.label + (app.optional ? " (optional)" : "")).join(", ")}</li>}
              </ul>
            )}
            {alreadyHave(screen.entry, state.bots) && <p className="mt-3 text-[12px] text-ink-secondary">You already have this. Creating it again makes a second copy.</p>}
            {error && <div role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>}
            {creating && <ImportScanProgress progress={check.progress} />}
            {guard && (
              <section aria-label={t("importGuard.listLabel")} className="mt-3 rounded-lg bg-inset px-3 py-2 text-[12px]">
                <p role={guard.status === 422 ? "alert" : undefined} className={guard.status === 422 ? "text-danger" : "text-ink-secondary"}>
                  {guard.status === 422 ? guardBlockedNote(guard.scan) : t("importGuard.reviewNote")}
                </p>
                <ImportGuardFindings scan={guard.scan} />
                {guard.status === 409 && (
                  <Checkbox checked={guardAcknowledged} onChange={setGuardAcknowledged} label={t("importGuard.acknowledge")} />
                )}
              </section>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <label htmlFor="hire-bot-job" className="mb-1.5 block text-[13px] font-medium">{label}</label>
              <Field icon={Search} className="h-12 text-[15px]" id="hire-bot-job" label={label}
                value={query} maxLength={HIRE_SENTENCE_MAX} readOnly={pending}
                placeholder={t(bot ? "ux.l6a.hire.placeholder" : "ux.face-g1a.example")}
                aria-describedby={typed && bot && owner ? "hire-bot-level hire-bot-short" : "hire-bot-short"}
                onChange={event => { remember(event.target.value, name); if (bot && !event.target.value) setName(suggestHireName(taken)); setQuery(event.target.value); setTopic(""); setBrowsing(false); setAllMatches(false); setError(""); setRanked(null); }}
                onKeyDown={event => { if (enterSaves(event)) { event.preventDefault(); submit(); } }}
              />
              <p id="hire-bot-short" className="lk-meta mt-1.5 empty:hidden" role="status">
                {!typed ? t(bot ? "ux.face-g1a.help" : "ux.face-g1a.teamHelp")
                  : bot ? !ready && t("ux.l6a.hire.tooShort")
                  : pending ? t("ux.face-g1a.sending")
                  : ready && chief ? t("ux.face-g1a.chief", { name: chief.name }) : t("ux.face-g1a.noChief")}
              </p>
            </div>
            {loadError && <p role="alert" className="text-danger">{loadError}</p>}
            {error && <p role="alert" className="text-danger">{error}</p>}
            {browsing && !topic && <Button kind="quiet" icon={ChevronLeft} onClick={() => setBrowsing(false)}>{t("ux.face-g1a.back")}</Button>}
            {typed && !browsing ? (
              <>
                {ranked === null && <span className="sr-only" role="status">{t("ux.face-g1a.looking")}</span>}
                {(bot || results.length > 0) && <Card className="bg-transparent [&_.lk-row]:min-h-14">
                  {results.length > 0 && <>
                    <CardSubhead>{t(bot ? "ux.face-g1a.matches" : "ux.face-g1a.teamMatches")}</CardSubhead>
                    {rows}
                    {matches.length > 3 && <Button kind="quiet" disabled={pending} onClick={() => setAllMatches(!allMatches)}>
                      {t(allMatches ? "ux.face-g1a.fewer" : "ux.face-g1a.showAll")}
                    </Button>}
                  </>}
                  {bot && <>
                    <CardSubhead>{t(results.length ? "ux.face-g1a.orCustom" : "ux.face-g1a.custom")}</CardSubhead>
                    <div className="grid items-end gap-4 px-5 pb-2 sm:grid-cols-[200px_1fr]">
                      <div>
                        <label htmlFor="hire-bot-name" className="mb-1.5 block text-[13px] font-medium">{t("ux.l6a.hire.nameLabel")}</label>
                        <Field id="hire-bot-name" label={t("ux.l6a.hire.nameLabel")} value={name} maxLength={HIRE_NAME_MAX} readOnly={pending} onChange={event => { remember(query, event.target.value); setName(event.target.value); }} />
                      </div>
                      {owner && <p id="hire-bot-level" className="lk-meta wrap-anywhere pb-2">{hireLevel(profile.name, levelName(mode))}</p>}
                    </div>
                  </>}
                </Card>}
                {!pending && <Button kind="quiet" icon={BookOpen} onClick={() => setBrowsing(true)}>{t("ux.face-g1a.library")}</Button>}
              </>
            ) : topic ? (
              <>
                <Button kind="quiet" icon={ChevronLeft} onClick={() => setTopic("")}>{t("ux.face-g1a.topics")}</Button>
                <Card title={topic}>{rows}</Card>
              </>
            ) : (
              <>
                <Divider>{topicsLabel}</Divider>
                <div className="flex flex-wrap gap-2">
                  {(showAllTopics ? topics : topics.slice(0, 8)).map(item =>
                    <Chip className="min-h-8 max-sm:min-h-11" key={item.name} onClick={() => setTopic(item.name)}>
                      {item.name} <span className="text-ink-secondary">{item.count}</span>
                    </Chip>)}
                  {!showAllTopics && topics.length > 8 && <Chip className="min-h-8 max-sm:min-h-11" onClick={() => setShowAllTopics(true)}>{t("ux.face-g1a.more")}</Chip>}
                  {catalog && <Chip className="min-h-8 max-sm:min-h-11" onClick={browse}>{t("ux.face-g1a.all", { count: catalog.length })}</Chip>}
                  {!catalog && !loadError && <span className="lk-meta">{t("ux.face-g1a.loading")}</span>}
                </div>
                <Divider>{t("ux.face-g1a.ways")}</Divider>
                <div className="[&>ul]:grid [&>ul]:grid-cols-1 sm:[&>ul]:grid-cols-3 [&>ul]:gap-2.5 [&_.lk-row]:h-full [&_.lk-row]:min-h-14 [&_.lk-row]:gap-2.5 [&_.lk-row]:px-3 [&_.lk-row]:py-2 [&_.lk-row-trail]:hidden [&_.lk-row-meta]:line-clamp-none [&_.lk-row-title>button]:line-clamp-none">
                  <Rows tiles>
                    <Row wrap lead={<Lead icon={bot ? Pencil : Users} />} title={blank} meta={t(bot ? "ux.face-g1a.blankHelp" : "ux.face-g1a.pickHelp")} onOpen={() => leaveSettingsPage(onBlank)} trail={<></>} />
                    <Row wrap lead={<Lead icon={FolderOpen} />} title={t("ux.face-g1a.file")} meta={t(bot ? "ux.face-g1a.botFile" : "ux.face-g1a.teamFile")} onOpen={onOpenFile} trail={<></>} />
                    <Row wrap lead={<Lead icon={BookOpen} />} title={t("ux.face-g1a.library")} meta={t(bot ? "ux.face-g1a.allBots" : "ux.face-g1a.allTeams")} onOpen={browse} trail={<></>} />
                  </Rows>
                </div>
                {bot && hermesDetected(state.instances) && <Button kind="quiet" onClick={() => setScreen({ kind: "hermes" })}>{t("ux.face-g1a.hermes")}</Button>}
              </>
            )}
          </div>
        )}
      </BoxBody>
      {screen.kind === "preview" && (
        <BoxFoot className="lk-dialog-foot">
          <Button kind="primary" disabled={!screen.preview || creating || guard?.status === 422 || (guard?.status === 409 && !guardAcknowledged)} onClick={() => { const { entry, preview } = screen; if (preview) leaveSettingsPage(() => void create(entry, preview)); }}>
            {t(creating ? "ux.face-g1a.creating" : "ux.face-g1a.create")}
          </Button>
        </BoxFoot>
      )}
      {screen.kind === "choose" && (
        <BoxFoot className="lk-dialog-foot">
          {((typed && !browsing) || topic) && <Button kind="quiet" className="mr-auto" disabled={pending} onClick={() => leaveSettingsPage(onBlank)}>{blank}</Button>}
          <Button kind="quiet" onClick={closeDialog}>{t(pending && !bot ? "ux.l6a.hire.close" : "ux.l6a.hire.cancel")}</Button>
          <Button kind="primary" disabled={!ready || pending || browsing} onClick={submit}>
            {pending ? t(bot ? "ux.l6a.hire.going" : "ux.face-g1a.building")
              : !bot ? t("ux.face-g1a.build") : typed ? t("ux.face-g1a.hire", { name: profile.name }) : t("ux.l6a.hire.go")}
          </Button>
        </BoxFoot>
      )}
    </div>
  );
}
