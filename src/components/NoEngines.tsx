import { ErrorCard } from "./ui/ErrorCard";
import { Button } from "./ui/Button";
// Shown instead of a chat when nothing on this machine can run a bot.
//
// The alternative — which is what used to happen — is a chat that looks
// completely functional until the first message, then fails with a raw spawn
// error. Every engine unavailable is a setup state, not an error state, so it
// gets a screen that says what to do rather than a bot that can't answer.
import { Cpu, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useStore } from "@/state/store";
import { useDesktopSurface } from "@/lib/use-surface";
import { isCloudHome } from "@/lib/cloud-workspace";
import { FluxKeyCard } from "./FluxKeyCard";
import { Row, Rows } from "./ui/Row";
import { EngineSetup, installCommandFor } from "@/components/EngineSetup";
import { InstanceProviderMark } from "@/components/ProviderIcons";
import { splitEngineRail } from "@/lib/engine-rail";
import { isNetworkOnly } from "@/lib/route-state";
import { t } from "@/lib/face-last1-words";
import { PhoneBotListBar } from "./OpenBotListButton";
import { WindowDragStrip } from "./WindowDragStrip";

export function NoEngines() {
  const { state, refreshInstances } = useStore();
  const desktop = useDesktopSurface();
  const [rechecking, setRechecking] = useState(false);

  // Only things you actually install belong in the install list. The
  // Box cloud runner also reports unavailable here, but it's configured with
  // a token in settings rather than installed, so listing it would just be a
  // dead end alongside the real options.
  const bundled = desktop && !isCloudHome() && state.instances.some(i => i.driverKind === "fuigoAgent" && i.enabled !== false);
  const engines = state.instances
    .filter((i) => i.install)
    // An engine with a command for this platform is one the user can act on
    // right now; the rest (GUI downloads, POSIX-only installers on Windows)
    // sort below so the actionable path is the obvious one.
    .sort((a, b) => {
      const aCmd = a.install?.native || installCommandFor(a.install) ? 0 : 1;
      const bCmd = b.install?.native || installCommandFor(b.install) ? 0 : 1;
      return aCmd - bCmd;
    });

  const recheck = async () => {
    setRechecking(true);
    try {
      await refreshInstances();
    } catch {
      // Offline or server down: the setup screen stays as it is, and the
      // next Check again asks once more (refreshInstances rejects, FOLLOW4).
    } finally {
      setRechecking(false);
    }
  };

  const [open, setOpen] = useState<string | null>(null);
  const { subscription, custom } = splitEngineRail(engines);
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-app">
      {/* No header row here, so phones get one that carries the drawer
          button and nothing else (OpenBotListButton.tsx). */}
      <WindowDragStrip />
      <PhoneBotListBar />
      <div className="m-auto w-full max-w-[592px] p-4">
        <ErrorCard standalone icon={Cpu} title={t(bundled ? "ux.face-last1.setup" : "noEngines.title")} text={t(bundled ? "ux.face-last1.included" : "ux.face-g6c.err.noEngines.text")}
          action={<Button onClick={recheck} disabled={rechecking} icon={rechecking ? Loader2 : RefreshCw}>
            {rechecking ? t("common.checking") : t("common.checkAgain")}
          </Button>}>
          {bundled && <FluxKeyCard />}
          <Rows>{[...subscription, ...custom].map(instance => {
            const route = isNetworkOnly(instance);
            const expanded = route || open === instance.instanceId;
            return <Row key={instance.instanceId} wrap title={instance.displayName} meta={t(instance.access === "custom" ? "engines.local" : "engines.cloud")}
              lead={<InstanceProviderMark instance={instance} size={16} />}
              actions={!route && <Button className="lk-small" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : instance.instanceId)}>{t("ux.face-g6c.setup")}</Button>}>
              <div hidden={!expanded}><EngineSetup choiceBot={state.bots?.find(bot => bot.id === state.selectedId)} instance={instance} intent={instance.access === "custom" ? "inject" : "cloud"} className="mt-2" /></div>
            </Row>;
          })}</Rows>
        </ErrorCard>
      </div>
    </main>
  );
}
