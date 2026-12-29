import "@/lib/face-g6b-words";
import { useState } from "react";

import { t } from "@/lib/i18n";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Row, Rows } from "./ui/Row";
import type { PhoneDevice } from "./PhoneSetupFlow";

/** "5 min ago", for a device list. */
export function lastSeenLabel(at: number, now = Date.now()): string {
  if (!Number.isFinite(at)) return t("ux.face-g6b.pair.unknown");
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 90) return t("ux.face-g6b.pair.now");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("ux.face-g6b.pair.minutes", { time: minutes });
  const hours = Math.round(minutes / 60);
  return hours < 24 ? t("ux.face-g6b.pair.hours", { time: hours }) : t("ux.face-g6b.pair.days", { time: Math.round(hours / 24) });
}

/** The pairing screen's answer to a full fleet.
 *
 * The companion only sends `candidates` once every slot is taken, already
 * sorted least recently seen first (`DeviceRegistry.replaceCandidates`), so
 * this renders them as given and never re-sorts. Replacing is the ordinary
 * revoke. The pairing code on screen survives it, so the phone that was
 * refused taps Try again and is in.
 *
 * Two taps, "Replace" then "Remove <name>?", because a revoke has no undo and
 * the list is exactly the owner's own devices. */
export function ReplaceOldDevice({
  candidates,
  max,
  busy,
  onReplace,
}: {
  candidates: PhoneDevice[];
  max?: number;
  busy: boolean;
  onReplace: (deviceId: string) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  if (!candidates.length) return null;
  return (
    <Card title={t("ux.face-g6b.pair.old")} className="mt-4 w-full text-left">
      <p className="lk-meta px-4">{t("ux.face-g6b.pair.full", { max: max ?? candidates.length })}</p>
      <Rows>
        {candidates.map((device) => {
          const seen = lastSeenLabel(device.lastSeenAt);
          const asking = confirming === device.id;
          const action = (
            <ReplaceDeviceAction
              name={device.name}
              seen={seen}
              busy={busy}
              confirming={asking}
              onAsk={() => setConfirming(device.id)}
              onCancel={() => setConfirming(null)}
              onConfirm={() => {
                setConfirming(null);
                onReplace(device.id);
              }}
            />
          );
          return (
            <Row key={device.id} title={device.name} wrap meta={t("ux.face-g6b.pair.last", { seen })} actions={!asking && action}>
              {asking && action}
            </Row>
          );
        })}
      </Rows>
    </Card>
  );
}

/** One row's action: "Replace" only asks; "Remove <name>?" revokes. */
export function ReplaceDeviceAction({
  name,
  seen,
  busy,
  confirming,
  onAsk,
  onCancel,
  onConfirm,
}: {
  name: string;
  seen: string;
  busy: boolean;
  confirming: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!confirming) {
    return (
      <Button disabled={busy} onClick={onAsk} aria-label={t("ux.face-g6b.pair.ask", { name, seen })} className="min-[520px]:h-8">
        {t("ux.face-g6b.pair.replace")}
      </Button>
    );
  }
  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      <Button kind="danger" disabled={busy} onClick={onConfirm} className="h-auto min-h-9 max-w-full whitespace-normal [overflow-wrap:anywhere]">
        {t("ux.face-g6b.pair.remove", { name })}
      </Button>
      <Button kind="quiet" disabled={busy} onClick={onCancel}>{t("projects.common.cancel")}</Button>
    </div>
  );
}
