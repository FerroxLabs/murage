import { useState } from "react";
import { PencilLine } from "lucide-react";
import { api, type Message } from "@/state/store";
import { respondWithFreshAuth } from "@/lib/fresh-auth";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ownWriteFields, type OwnWriteField } from "../../shared/own-write-card";
// Reviewed labels reused for the top-level body fields a writer proposal carries most; any other field shows its own name in words, and an
// inner field names its parents first ("Model selection: Model", Sean YES :14985), so it never borrows a top-level label.
const FIELD_LABELS: Record<string, LocaleKey> = { name: "settings.bot.identity.name", title: "settings.bot.identity.title",
  instructions: "settings.bot.identity.instructions", personality: "settings.bot.identity.personality", model: "settings.bot.model.title", target: "settings.l6.usage.colBot" };
const words = (key: string) => key.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/^./, c => c.toUpperCase());
const fieldLabel = ({ key, parents }: OwnWriteField) => parents.length ? [...parents, key].map(words).join(": ") : Object.hasOwn(FIELD_LABELS, key) ? t(FIELD_LABELS[key]!) : words(key);
const fieldValue = (field: OwnWriteField) => field.value === null ? t("projects.sheet.none") : typeof field.value === "boolean" ? t(field.value ? "learningScreen.yes" : "learningScreen.no") : field.value;
/** `onSettled` (the Inbox and Needs you, q1026-carried-b H58): the answer was accepted, so a surface listing waiting cards can let this one go. */
export function OwnWriteCard({ threadId, message, onSettled }: { threadId: string; message: Message; onSettled?: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const card = message.card, writer = card?.writer;
  if (!card || !writer) return null;
  const answer = async (behavior: "allow" | "deny") => {
    setBusy(true); setError("");
    const body = { requestId: card.requestId, behavior, stateRevision: writer.stateRevision };
    const post = (extra?: Record<string, unknown>) => api(`/api/threads/${encodeURIComponent(threadId)}/respond`, { method: "POST", body: JSON.stringify({ ...body, ...extra }) });
    try {
      if (behavior === "allow") await respondWithFreshAuth(post, { threadId, requestId: card.requestId!, decision: "allow", card, reason: card.title });
      else await post();
      onSettled?.();
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("ownWrite.unavailable")); }
    finally { setBusy(false); }
  };
  return <section className="w-full max-w-[840px] rounded-2xl border border-hairline/50 bg-card p-4" data-testid="own-write-card">
    <h3 className="flex items-center gap-2 text-[15px] font-semibold text-ink"><PencilLine size={16} aria-hidden />{t("ownWrite.title")}</h3>
    {writer.state === "waiting" && !writer.restored && <p className="mt-1 text-[13px] text-ink">{t("ownWrite.effect")}</p>}
    <p className="mt-1 text-[13px] text-ink-secondary">{t(`ownWrite.${writer.state}` as "ownWrite.waiting")}</p>
    <p className="mt-1 text-[12px] text-ink-secondary">{writer.ref}</p>
    <dl className="mt-3 max-h-72 overflow-auto rounded-lg bg-inset p-3 text-[13px] text-ink" data-testid="own-write-fields">
      {ownWriteFields(writer.detail).map((field, index) => <div key={index} className={index ? "mt-2" : undefined}>
        {field.key && <dt className="text-[12px] text-ink-secondary">{fieldLabel(field)}</dt>}
        <dd className="whitespace-pre-wrap break-words">{fieldValue(field)}</dd>
      </div>)}
    </dl>
    {writer.restored && <p className="mt-2 text-[13px] text-ink-secondary">{t("ownWrite.restored")}</p>}
    {error && <p role="alert" className="mt-2 text-[13px] text-warning">{error}</p>}
    {writer.state === "waiting" && <div className="mt-3 flex flex-wrap gap-2">
      {!writer.restored && <button type="button" disabled={busy} onClick={() => void answer("allow")} className="min-h-11 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-white disabled:opacity-50">{t("ownWrite.allow")}</button>}
      <button type="button" disabled={busy} onClick={() => void answer("deny")} className="min-h-11 rounded-lg border border-hairline/50 px-4 py-2 text-[13px] text-ink disabled:opacity-50">{t("ownWrite.deny")}</button>
    </div>}
  </section>;
}
