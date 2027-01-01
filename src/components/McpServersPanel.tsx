// The MCP servers tab of the Plugins dialog. Every route it calls is
// desktop-only, so this renders only inside the packaged app. Configured
// secret VALUES never come back from the harness: the form shows each saved
// key with an empty value, and an empty value beside a known key is the
// write-only "keep what is stored" placeholder. A server is added by pasting a
// link, a command or a config snippet (McpAddSection); secrets and sign-in go
// through the desktop shell (src/lib/mcp-bridge.ts), never through this page's
// requests.
import "@/lib/face-g6a-words";
import { sw } from "@/lib/settings-words";
import { useFrameDraft } from "@/lib/settings-drafts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Ellipsis,
  Plug,
  FlaskConical,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ServerCog,
  ChevronDown,
  Trash2,
} from "lucide-react";

import { Button, IconButton } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { BOX_SAVE_ROW } from "./ui/BoxShell";
import { Dialog } from "./ui/Dialog";
import { EmptyState } from "./ui/EmptyState";
import { Field, TextArea } from "./ui/Field";
import { Menu, MenuRow } from "./ui/Menu";
import { Notice } from "./ui/Notice";
import { Lead, Row, Rows } from "./ui/Row";
import { Switch } from "./ui/Switch";
import { t } from "@/lib/apps-words-pack";
import { displayArgs, envForBody, hostOf, probeToolCount, removeServer, signInTo, testServer, testWaitKey, type ProbeView } from "@/lib/mcp-add-flow";
import { savedProbeSentence } from "@/lib/mcp-card-view";
import { McpOwnAppForm } from "./McpOwnAppForm";
import { useMcpBridge } from "@/lib/use-mcp-bridge";
import { isCloudHome } from "@/lib/cloud-workspace";
import { showsConnect } from "@/lib/mcp-cloud-connect";
import { McpConnectButton } from "./McpConnectButton";
import { api } from "@/state/store";
import { NETLIFY_TOKEN_ENTRY } from "../../shared/published-sites";
import { McpAddSection } from "./McpAddSection";

export interface McpServerListing {
  kind?: "stdio";
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  enabled: boolean;
  rev?: string;
  /** Why Murage turned it off at load (Rule 57a: `name-collision:<survivor>`). */
  disabledReason?: string;
  /** Item 118: key names a bot declared that still wait for the owner's value. */
  pendingKeys?: string[];
  status?: "ready" | "needs-key";
}

/** A server added by link (0.1.62). Names and a masked link only, never a value. */
export interface McpRemoteServerListing {
  kind: "remote";
  name: string;
  url: string;
  host: string;
  transport?: "http" | "sse";
  auth: "none" | "oauth" | "header";
  headerNames: string[];
  local?: "this-computer" | "local-network";
  enabled: boolean;
  rev?: string;
  disabledReason?: string;
  /** Item 118: header names a bot declared that still wait for the owner's value. */
  pendingKeys?: string[];
  status: "ready" | "needs-sign-in" | "needs-key" | "unknown";
}

/** Rule 57a: the server another one's name clashed with, when Murage turned this one off for it. */
export function nameClashWith(server: { disabledReason?: string }): string | null {
  const reason = server.disabledReason ?? "";
  return reason.startsWith("name-collision:") && reason.length > "name-collision:".length ? reason.slice("name-collision:".length) : null;
}

/** What a Test on a saved server says while it waits. */
export function SavedTestWait({ elapsed }: { elapsed: number }) {
  return <div role="status" className="mt-3 text-[12px] text-ink-secondary">{t(testWaitKey(elapsed, false))}</div>;
}

type AnyListing = McpServerListing | McpRemoteServerListing;
const isRemote = (server: AnyListing): server is McpRemoteServerListing => server.kind === "remote";
/** The key names that hold a value: a pending key (item 118) holds none yet. */
export const savedKeyNames = (server: AnyListing): string[] =>
  (isRemote(server) ? server.headerNames : server.envKeys).filter((name) => !(server.pendingKeys ?? []).includes(name));

interface McpDraft {
  name: string;
  command: string;
  args: string;
  env: string;
}

const EMPTY_DRAFT: McpDraft = { name: "", command: "", args: "", env: "" };
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseMcpArguments(value: string): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function parseMcpEnvironment(
  value: string,
  savedKeys: readonly string[] = [],
): { ok: true; env: Record<string, string | true> } | { ok: false; error: string } {
  const saved = new Set(savedKeys);
  const env: Record<string, string | true> = {};
  for (const original of value.split(/\r?\n/)) {
    const line = original.trim();
    if (!line) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) return { ok: false, error: `Use KEY=value for “${line}”.` };
    const key = line.slice(0, equals).trim();
    const secret = line.slice(equals + 1);
    if (!ENV_NAME.test(key)) return { ok: false, error: `“${key}” is not a valid environment variable.` };
    if (Object.hasOwn(env, key)) return { ok: false, error: `“${key}” is listed more than once.` };
    env[key] = secret === "" && saved.has(key) ? true : secret;
  }
  return { ok: true, env };
}

function runsSomethingElse(existing: McpServerListing, command: string, args: readonly string[]): boolean {
  return command !== existing.command || JSON.stringify(args) !== JSON.stringify(existing.args);
}

/** The saved env names an edit would hand to a different command: the owner is
 * asked before they are kept (review L6). Empty when nothing is at risk. */
export function savedKeysAtRisk(
  existing: McpServerListing | undefined,
  command: string,
  args: readonly string[],
  env: Record<string, string | true>,
): string[] {
  if (!existing || !runsSomethingElse(existing, command, args)) return [];
  return Object.entries(env).filter(([, value]) => value === true).map(([key]) => key);
}

/** A saved command server as its row shows it: a credential left in the
 * arguments is hidden, as on the add card (review L5). */
export function commandDetails(server: { command: string; args: readonly string[] }): string {
  return [server.command, ...displayArgs(server.args)].join(" ");
}

function draftFor(server: McpServerListing): McpDraft {
  return {
    name: server.name,
    command: server.command,
    args: server.args.join("\n"),
    // Values are intentionally never returned by the server. A blank value
    // beside an existing key is a write-only “keep saved value” placeholder.
    env: server.envKeys.map((key) => `${key}=`).join("\n"),
  };
}

export function McpServersPanel({ embedded = false, reconnectName, onReconnected }: { embedded?: boolean; reconnectName?: string; onReconnected?: () => void } = {}) {
  const { bridge: shell, ready: shellReady } = useMcpBridge();
  const [allServers, setServers] = useState<AnyListing[] | null>(null);
  // The entry that only holds a pasted Netlify token is not a server the owner manages here.
  const servers = allServers === null ? null : allServers.filter((server) => server.name !== NETLIFY_TOKEN_ENTRY && (!reconnectName || server.name === reconnectName));
  // Item 118: servers bots filed that still wait for the owner (the same count the filing tool stops at).
  const waitingForReview = (servers ?? []).filter((server) => !server.enabled && (server.disabledReason ?? "").startsWith("Added by ")).length;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const canSearch = embedded && (servers?.length ?? 0) > 8;
  const matching = canSearch && query ? servers?.filter(server => server.name.toLowerCase().includes(query.trim().toLowerCase())) : servers;
  const shown = embedded ? matching?.slice(0, limit) : matching;
  const [editing, setEditing] = useState<string | null>(null);
  /** Saved env names awaiting the owner's keep-or-clear answer after a command edit. */
  const [askKeep, setAskKeep] = useState<string[] | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<McpDraft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [probe, setProbe] = useState<Record<string, { rev?: string; result: ProbeView }>>({});
  const [removing, setRemoving] = useState<string | null>(null);
  const [ownApp, setOwnApp] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null);
  const edited = servers?.find((server): server is McpServerListing => !isRemote(server) && server.name === editing);
  const original = edited && draftFor(edited);
  useFrameDraft(Boolean((renaming && renaming.to !== renaming.from) || (editing && (!original ||
    draft.command !== original.command || draft.args !== original.args || draft.env !== original.env))));
  const [elapsed, setElapsed] = useState(0);
  const loadGeneration = useRef(0);

  const load = useCallback(() => {
    const generation = ++loadGeneration.current;
    setBusy("load");
    setError(null);
    return api("/api/mcp/servers")
      .then((result) => {
        if (generation === loadGeneration.current) setServers(result.servers ?? []);
      })
      .catch((cause) => {
        if (generation === loadGeneration.current) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (generation === loadGeneration.current) setBusy(null);
      });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A clock for a Test that may take a minute (a command that downloads first).
  const testing = busy?.startsWith("test:") ?? false;
  useEffect(() => {
    if (!testing) return;
    setElapsed(0);
    const timer = setInterval(() => setElapsed((seconds) => seconds + 1), 1000);
    return () => clearInterval(timer);
  }, [testing]);

  const closeEditor = () => {
    setAskKeep(null);
    setEditing(null);
    setDraft(EMPTY_DRAFT);
  };

  const save = async (choice?: "keep" | "clear") => {
    const name = draft.name.trim();
    const command = draft.command.trim();
    if (!name || !command) {
      setError(t("mcp.edit.needBoth"));
      return;
    }
    const existing = edited;
    const parsedEnv = parseMcpEnvironment(draft.env, existing?.envKeys);
    if (!parsedEnv.ok) {
      setError(parsedEnv.error);
      return;
    }
    const bridge = shell;
    // Editing what the server runs while it holds saved values: the owner says
    // whether those values go to the new command. Never decided silently.
    const args = parseMcpArguments(draft.args);
    const runsSomethingNew = existing !== undefined && runsSomethingElse(existing, command, args);
    const keptKeys = savedKeysAtRisk(existing, command, args, parsedEnv.env);
    if (keptKeys.length > 0 && choice === undefined) {
      setAskKeep(keptKeys);
      return;
    }
    setAskKeep(null);
    const sendEnv = choice === "clear" ? Object.fromEntries(Object.entries(parsedEnv.env).filter(([, value]) => value !== true)) : parsedEnv.env;
    const { body: env, secrets } = envForBody(sendEnv, bridge);
    setBusy("save");
    loadGeneration.current += 1;
    setError(null);
    setNotice(null);
    try {
      const result = await api(`/api/mcp/servers/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: JSON.stringify({ command, args, env, ...(existing ? { enabled: existing.enabled } : {}), ...(runsSomethingNew && existing && existing.envKeys.length > 0 ? { keepSavedValues: choice === "keep" } : {}) }),
      });
      // Only after the save: a value saved before it would be refused (NEXT-T11).
      if (bridge && Object.keys(secrets).length > 0) {
        const saved = await bridge.saveSecrets(name, { env: secrets });
        if (!saved.ok) throw new Error(saved.message);
      }
      setServers(result.servers);
      setNotice(t("mcp.notice.updated", { name }));
      closeEditor();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  /** Rule 57a's rename action: the owner names the server; it stays off until they turn it on. */
  const rename = async () => {
    if (!renaming) return;
    const { from, to } = renaming;
    setBusy(`rename:${from}`);
    loadGeneration.current += 1;
    setError(null);
    try {
      const result = await api(`/api/mcp/servers/${encodeURIComponent(from)}`, { method: "PATCH", body: JSON.stringify({ name: to.trim() }) });
      setServers(result.servers);
      setRenaming(null);
      setNotice(t("mcp.notice.renamed", { from, to: to.trim() }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (server: AnyListing) => {
    setBusy(`toggle:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    try {
      const result = await api(`/api/mcp/servers/${server.name}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !server.enabled }),
      });
      setServers(result.servers);
      setNotice(t("mcp.notice.switched", { name: server.name, state: server.enabled ? t("mcp.notice.stateOff") : t("mcp.notice.stateOn") }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const test = async (server: AnyListing) => {
    setBusy(`test:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    setProbe((current) => {
      const next = { ...current };
      delete next[server.name];
      return next;
    });
    const result = await testServer({ api, bridge: shell }, server.name, !isRemote(server));
    setProbe((current) => ({ ...current, [server.name]: { rev: server.rev, result } }));
    setBusy(null);
    void load();
  };

  const signIn = async (server: McpRemoteServerListing) => {
    setBusy(`signin:${server.name}`);
    setError(null);
    // SR14: a sign-in that throws (the desktop bridge is not ready while the server restarts) gives the panel's buttons back, like save and toggle
    let signed: Awaited<ReturnType<typeof signInTo>>;
    try {
      signed = await signInTo({ api, bridge: shell }, server.name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    } finally {
      setBusy(null);
    }
    if (!signed.ok) {
      if (!signed.cancelled) {
        setError(signed.message || t("mcp.card.signin.desktopOnly"));
        setOwnApp(signed.ownApp ? server.name : null);
      }
      return;
    }
    setOwnApp(null);
    await test(server);
    onReconnected?.();
  };

  const remove = async (server: AnyListing) => {
    setBusy(`delete:${server.name}`);
    loadGeneration.current += 1;
    setError(null);
    let result: Awaited<ReturnType<typeof removeServer>>;
    try {
      result = await removeServer({ api, bridge: shell }, server.name);
    } catch (cause) {
      result = { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
    if (!result.ok) {
      setError(result.message);
      setBusy(null);
      setRemoving(null);
      return;
    }
    setNotice(result.message ?? t("mcp.remove.done"));
    setProbe((current) => {
      const next = { ...current };
      delete next[server.name];
      return next;
    });
    if (editing === server.name) closeEditor();
    setRemoving(null);
    setBusy(null);
    await load();
  };

  const idle = busy === null;
  const checked = (server: AnyListing) => {
    const receipt = probe[server.name];
    return receipt?.rev === server.rev ? receipt?.result : undefined;
  };
  const needsAttention = (server: AnyListing) => server.status === "needs-sign-in" || server.status === "needs-key" || checked(server)?.ok === false;
  const attentionRows = embedded ? servers?.filter(needsAttention) ?? [] : [];
  const attention = attentionRows[0];
  const attentionProbe = attention && checked(attention);
  let summary = null;
  if (embedded && servers?.length) {
    const enabled = servers.filter(server => server.enabled).length;
    const working = servers.filter(server => server.enabled && !needsAttention(server) && checked(server)?.ok === true).length;
    const off = servers.filter(server => !server.enabled && !needsAttention(server)).length;
    const unchecked = servers.length - working - attentionRows.length - off;
    summary = <>{sw("settings.mcp.enabledCount", { enabled, total: servers.length })}<br />
      {sw("settings.mcp.healthCount", { working, attention: attentionRows.length, off, unchecked })}</>;
  }
  const add = <Button icon={Plus} disabled={(embedded && adding) || !shellReady}
    kind={embedded && !attention ? "primary" : undefined} onClick={() => { setAdding(true); closeEditor(); setError(null); setNotice(null); }}>{embedded ? sw("settings.mcp.add") : t("mcp.panel.add")}</Button>;
  const failure = error && <div role="alert"><Notice title={error} tone="bad" /></div>;
  const empty = servers?.length === 0;
  const caution = (
    <Notice title={t("ux.face-g6a.tools.caution")}>
      <details className="group lk-meta">
        <summary className="flex min-h-11 cursor-pointer items-center gap-1">
          {t("ux.face-g6a.tools.how")}<ChevronDown className="lk-ico group-open:rotate-180" />
        </summary>
        <p>{t("ux.face-g6a.tools.details")}</p>
        {(!embedded || !empty) && <p>{t("mcp.panel.lede")}</p>}
      </details>
    </Notice>
  );
  return (
    <div data-mcp-embedded={embedded || undefined} className="min-w-0 space-y-4">
      {summary && <Notice tone={attention ? "warn" : undefined} title={summary} text={attention && <>
        <span className="font-medium text-ink">{attention.name}</span>{" · "}
        {attention.status === "needs-sign-in" ? t("mcp.row.needsSignIn") : attention.status === "needs-key" ? t("mcp.row.needsKey")
          : attentionProbe?.ok === false ? savedProbeSentence(attentionProbe, isRemote(attention) ? hostOf(attention.url) : "") : null}
      </>} action={attention && <Button kind="primary" disabled={!idle} onClick={() => void test(attention)}>{sw("settings.mcp.check")}</Button>} />}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!embedded && <h3 className="mr-auto font-semibold">{t("mcp.panel.heading")}</h3>}
        {!empty && add}
        <IconButton icon={RefreshCw} name={t("mcp.panel.refresh")} data-setting-control={embedded ? "mcp-servers-heading" : undefined}
          disabled={!idle} onClick={() => void load()} />
      </div>
      {!embedded && caution}
      {!editing && !renaming && failure}
      {notice && <Notice tone="ok" title={notice} />}
      {adding && <McpAddSection embedded={embedded} onClose={() => setAdding(false)} onChanged={() => void load()} onNotice={setNotice} />}
      {editing && <Dialog size={560} title={t("mcp.edit.title", { name: editing })} onClose={closeEditor} actions={<>
        <Button kind="quiet" onClick={closeEditor}>{t("mcp.add.cancel")}</Button>
        <Button kind="primary" disabled={!idle} onClick={() => void save()}>{t("mcp.edit.save")}</Button>
      </>}>
        <div className="space-y-3">
          <div><p className="lk-meta">{t("mcp.edit.name")}</p>
            <Field label={t("mcp.edit.name")} disabled value={draft.name} maxLength={32} /></div>
          <div><p className="lk-meta">{t("mcp.edit.command")}</p>
            <Field label={t("mcp.edit.command")} autoFocus value={draft.command} onChange={event => setDraft(current => ({ ...current, command: event.target.value }))} placeholder="npx" /></div>
          <div><p className="lk-meta">{t("mcp.edit.args")}</p>
            <TextArea label={t("mcp.edit.args")} value={draft.args} onChange={event => setDraft(current => ({ ...current, args: event.target.value }))} placeholder={"-y\n@modelcontextprotocol/server-github"} rows={5} /></div>
          <div><p className="lk-meta">{t("mcp.edit.env")}</p>
            <TextArea label={t("mcp.edit.env")} value={draft.env} onChange={event => setDraft(current => ({ ...current, env: event.target.value }))} placeholder="GITHUB_TOKEN=…" rows={5} />
            <p className="lk-meta">{t("mcp.edit.envHint")}</p>
          </div>
          {failure}
          {askKeep && <div role="alert" className={`${BOX_SAVE_ROW} bg-card`} data-testid="mcp-keep-values">
            <Notice tone="warn" title={t("mcp.edit.keepAsk", { keys: askKeep.join(", ") })}>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button disabled={!idle} onClick={() => void save("keep")}>{t("mcp.edit.keepYes")}</Button>
                <Button disabled={!idle} onClick={() => void save("clear")}>{t("mcp.edit.keepNo")}</Button>
              </div>
            </Notice>
          </div>}
        </div>
      </Dialog>}
      {renaming && <Dialog size={440} title={t("mcp.row.renameAria", { name: renaming.from })} onClose={() => setRenaming(null)} actions={<>
        <Button kind="quiet" onClick={() => setRenaming(null)}>{t("mcp.rename.cancel")}</Button>
        <Button kind="primary" type="submit" form="rename-server" disabled={!idle || !renaming.to.trim()}>{t("mcp.rename.save")}</Button>
      </>}>
        <form id="rename-server" onSubmit={event => { event.preventDefault(); void rename(); }}>
          <label htmlFor="server-name" className="lk-meta">{t("mcp.rename.label", { name: renaming.from })}</label>
          <Field id="server-name" label={t("mcp.rename.label", { name: renaming.from })} autoFocus value={renaming.to}
            onChange={event => setRenaming({ from: renaming.from, to: event.target.value })} spellCheck={false} autoCapitalize="off" autoComplete="off" />
        </form>
        {failure}
      </Dialog>}
      {canSearch && (
        <Field type="search" icon={Search} label={sw("settings.mcp.find")} placeholder={sw("settings.mcp.find")} value={query}
          onChange={event => { setQuery(event.target.value); setLimit(60); }} />
      )}
      {waitingForReview >= (embedded ? 1 : 3) && <Notice tone="warn" title={t("mcp.panel.waiting", { count: waitingForReview })} />}
      {servers === null ? (
        <div className="lk-meta flex items-center justify-center gap-2 py-12"><Loader2 size={14} className="animate-spin" /><span>{t("mcp.panel.loading")}</span></div>
      ) : empty ? <EmptyState icon={ServerCog} title={t("mcp.panel.empty")} text={embedded ? t("mcp.panel.lede") : undefined} actions={add} /> : !shown?.length ? (
        <p role="status" className="text-[13px] text-ink-secondary">{sw("settings.mcp.noMatches")}</p>
      ) : (
        <div className={embedded ? "lk-card [&>.lk-rows]:p-0" : undefined}><Rows>
          {shown.map((server) => {
            const result = checked(server);
            const remote = isRemote(server);
            const cloudConnect = showsConnect({ cloud: isCloudHome(), server });
            const needsSignIn = remote && server.status === "needs-sign-in" && !cloudConnect;
            // SE18 (MAIN-RULING :21995): a signed-in OAuth link row also offers Sign in (a relay line asks for it there); a Cloud home's
            // control is Connect, and a header-key or no-auth row has no sign-in. The badge stays for needs-sign-in only.
            const offersSignIn = remote && server.auth === "oauth" && !isCloudHome();
            const needsKey = server.status === "needs-key";
            const host = remote ? hostOf(server.url) : "";
            const open = expanded === server.name;
            const menuLabel = t("ux.face-g6a.tools.menu", { name: server.name });
            const toggleDetails = () => setExpanded(open ? null : server.name);
            const clash = nameClashWith(server);
            return <Row key={server.name} wrap title={server.name} lead={<Lead icon={Plug} />} onOpen={toggleDetails} expanded={open}
              meta={remote ? t("mcp.row.sourceLink", { host }) : t("mcp.row.sourceCommand")}
              trail={needsSignIn || cloudConnect ? <Badge tone="warn">{t("mcp.row.needsSignIn")}</Badge>
                : needsKey ? <Badge tone="warn">{t("mcp.row.needsKey")}</Badge>
                : <Badge tone={server.enabled ? "ok" : undefined}>{t(server.enabled ? "mcp.row.on" : "mcp.row.off")}</Badge>}
              actions={<>
                <Switch className={embedded ? "settings-switch" : undefined} checked={server.enabled} disabled={!idle} busy={busy === `toggle:${server.name}`} onChange={() => void toggle(server)}
                  aria-label={t(server.enabled ? "mcp.row.turnOffAria" : "mcp.row.turnOnAria", { name: server.name })} />
                <Menu label={menuLabel} align="end" trigger={props => <IconButton {...props} icon={Ellipsis} name={menuLabel} disabled={!idle} />}>
                  {(!embedded || !open) && <MenuRow label={embedded ? sw("settings.mcp.check") : t("mcp.row.test")} icon={FlaskConical} detail={t("mcp.row.testTip")} onSelect={() => void test(server)} />}
                  {offersSignIn && <MenuRow icon={KeyRound} label={t("mcp.row.signIn")} detail={t("mcp.row.signInTip", { host })} onSelect={() => void signIn(server)} />}
                  {clash && <MenuRow icon={Pencil} label={t("mcp.row.rename")} onSelect={() => { setRenaming({ from: server.name, to: "" }); setError(null); setNotice(null); }} />}
                  {!remote && <MenuRow icon={Pencil} label={t("ux.face-g6a.tools.edit")} onSelect={() => { setEditing(server.name); setDraft(draftFor(server)); setAdding(false); setError(null); setNotice(null); }} />}
                  <MenuRow label={t("mcp.row.details")} onSelect={toggleDetails} />
                  <MenuRow danger icon={Trash2} label={t("mcp.remove.yes")} onSelect={() => setRemoving(server.name)} />
                </Menu>
              </>}>
              {open && <div className="flex flex-wrap items-center justify-between gap-2 lk-meta">
                <div className="min-w-0 break-all">
                  <code>{remote ? server.url : commandDetails(server)}</code>
                  {savedKeyNames(server).length > 0 && <p>{t("mcp.row.secretsSaved", { names: savedKeyNames(server).join(", ") })}</p>}
                </div>
                {embedded && <Button icon={FlaskConical} disabled={!idle} onClick={() => void test(server)}>{sw("settings.mcp.check")}</Button>}
              </div>}
              {clash && <p className="lk-meta">{t("mcp.row.nameClash", { other: clash })}</p>}
              {!server.enabled && server.disabledReason && !clash && <p className="lk-meta">{server.disabledReason}</p>}
              {!!server.pendingKeys?.length && <p className="lk-meta">{t("mcp.row.pending", { names: server.pendingKeys.join(", ") })}</p>}
              {cloudConnect && <McpConnectButton name={server.name} host={host} disabled={!idle} onConnected={() => { void load(); onReconnected?.(); }}
                signedIn={async () => { const result = await api("/api/mcp/servers"); const row = (result.servers as AnyListing[] | undefined)?.find(s => s.name === server.name); return row && isRemote(row) ? row.status === "ready" : null; }} />}
              {removing === server.name && <Dialog size={440} title={t("mcp.remove.confirm", { name: server.name })} onClose={() => setRemoving(null)} actions={<>
                <Button kind="quiet" onClick={() => setRemoving(null)}>{t("mcp.remove.keep")}</Button>
                <Button kind="danger" disabled={!idle} onClick={() => void remove(server)}>{t("mcp.remove.yes")}</Button>
              </>} />}
              {busy === `test:${server.name}` && !remote && elapsed >= 2 && <SavedTestWait elapsed={elapsed} />}
              {offersSignIn && ownApp === server.name && shell?.useOwnApp &&
                <McpOwnAppForm name={server.name} save={shell.useOwnApp} />}
              {result && <Notice tone={result.ok ? "ok" : "bad"} title={result.ok
                ? result.tools.length ? t("mcp.row.connectedTools", { count: probeToolCount(result), names: result.tools.map(tool => tool.name).join(", ") }) : t("mcp.row.connectedNoTools")
                : savedProbeSentence(result, host)} />}
            </Row>;
          })}
        </Rows></div>
      )}
      {embedded && matching && matching.length > limit && <Button onClick={() => setLimit(limit + 60)}>
        {sw("settings.mcp.more", { count: Math.min(60, matching.length - limit) })}
      </Button>}
      {embedded && caution}
    </div>
  );
}
