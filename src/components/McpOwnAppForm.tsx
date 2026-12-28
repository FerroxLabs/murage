import { useFrameDraft } from "@/lib/settings-drafts";
import { useRef, useState, type FormEvent } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import { t } from "@/lib/i18n";
import type { McpBridge } from "@/lib/mcp-bridge";

export function McpOwnAppForm({ name, save }: { name: string; save: McpBridge["useOwnApp"] }) {
  const formRef = useRef<HTMLFormElement>(null);
  useFrameDraft(() => Array.from(formRef.current?.querySelectorAll("input") ?? []).some(input => input.value.length > 0));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [app, setApp] = useState<{ redirectUri: string; tokenHost: string }>();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const clientId = String(fields.get("clientId") ?? "");
    const clientSecret = String(fields.get("clientSecret") ?? "");
    form.reset();
    setError("");
    setBusy(true);
    try {
      const result = await save(name, { clientId, ...(clientSecret ? { clientSecret } : {}) });
      if (result.ok) setApp({ redirectUri: result.redirectUri, tokenHost: result.tokenHost });
      else setError(result.message);
    } catch {
      setError(t("mcp.ownApp.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="group lk-meta">
      <summary className="flex min-h-11 cursor-pointer items-center justify-between text-ink">{t("mcp.ownApp.open")}<ChevronDown className="lk-ico group-open:rotate-180" /></summary>
      {app && (
        <div role="status" className="mt-2 break-all">
          <p>{t("mcp.ownApp.redirect", { host: app.tokenHost })}</p>
          <code className="select-all">{app.redirectUri}</code>
        </div>
      )}
      <p data-testid="mcp-own-app-undo" className="mt-2">{t("mcp.ownApp.undoHint")}</p>
      <form ref={formRef} onSubmit={(event) => void submit(event)} className="mt-2 space-y-2" autoComplete="off">
        <div>
          <p>{t("mcp.ownApp.clientId")}</p>
          <Field label={t("mcp.ownApp.clientId")} name="clientId" required disabled={busy} />
        </div>
        <div>
          <p>{t("mcp.ownApp.optionalValue")}</p>
          <Field label={t("mcp.ownApp.optionalValue")} name="clientSecret" type="password" autoComplete="new-password" disabled={busy} />
        </div>
        <Button type="submit" disabled={busy}>{busy ? t("mcp.card.saving") : t("mcp.ownApp.save")}</Button>
        {error && <p role="alert">{error}</p>}
      </form>
    </details>
  );
}
