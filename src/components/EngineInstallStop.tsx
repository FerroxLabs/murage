// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { api } from "@/state/store";

export function EngineInstallStop({ instanceId, onError, onStopped }: {
  instanceId: string; onError: (message: string) => void; onStopped?: () => void;
}) {
  const [stopping, setStopping] = useState(false);
  async function stop() {
    setStopping(true);
    try {
      await api(`/api/engine-management/${encodeURIComponent(instanceId)}`, { method: "POST", body: JSON.stringify({ action: "stop" }) });
      onStopped?.();
    } catch { setStopping(false); onError("Could not stop the installation. Try again."); }
  }
  return <div className="mt-2 text-[12px] text-ink-secondary">
    <span role="status">Still working. Quitting Murage stops the installation.</span>
    <button type="button" disabled={stopping} onClick={() => void stop()} className="ml-2 rounded-lg border border-hairline/40 px-3 py-2 text-ink">Stop</button>
  </div>;
}
