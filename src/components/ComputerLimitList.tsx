// SE06 (1.0.26): "This account has reached its computer limit" used to send the owner to remove an old computer with no place in the
// app to do it. Shown under that message: the account's other computers (electron/companion-account-service.mjs computers), each with
// Remove (removeComputer); once one is removed, onFreed retries connecting this computer.
import { useEffect, useState } from "react";
import type { CompanionAccountComputer } from "../types/muragebox";
import { normalizePhoneSetupActionError } from "../lib/phone-setup";

const FALLBACK = "Murage couldn't change this account's computers. Try again.";

type Bridge = { computers?: () => Promise<CompanionAccountComputer[]>; removeComputer?: (id: string) => Promise<CompanionAccountComputer[]> };

export function ComputerLimitList({ bridge, onFreed }: { bridge: Bridge | null; onFreed: () => void }) {
  const [list, setList] = useState<CompanionAccountComputer[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  useEffect(() => {
    let live = true;
    bridge?.computers?.().then(next => { if (live) setList(next); }, failure => { if (live) setError(normalizePhoneSetupActionError(failure, FALLBACK)); });
    return () => { live = false; };
  }, [bridge]);
  if (!bridge?.computers || !bridge.removeComputer) return null;
  const remove = async (id: string) => {
    setBusy(id); setError("");
    try { setList(await bridge.removeComputer!(id)); onFreed(); }
    catch (failure) { setError(normalizePhoneSetupActionError(failure, FALLBACK)); }
    finally { setBusy(""); }
  };
  return (
    <div data-testid="computer-limit-list" className="mt-4 flex flex-col gap-2">
      {list?.length === 0 && <p className="text-[12.5px] text-ink-secondary">No other computers are on this account now. Try again.</p>}
      {list?.map(computer => (
        <div key={computer.id} className="flex items-center justify-between gap-3 rounded-lg border border-hairline/50 px-3 py-2 text-[13px] text-ink">
          <span className="min-w-0 truncate">{computer.name}</span>
          <button type="button" disabled={Boolean(busy)} onClick={() => void remove(computer.id)}
            className="min-h-9 shrink-0 rounded-lg border border-hairline/70 px-3 text-[12.5px] font-medium text-ink hover:bg-raised disabled:opacity-50">
            {busy === computer.id ? "Removing…" : "Remove"}
          </button>
        </div>
      ))}
      {error && <p role="alert" className="text-[12.5px] text-danger">{error}</p>}
    </div>
  );
}
