// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page look-health.human.spec.ts drives: the real sidebar and the real Health page on the real
// store, laid out as App.tsx lays them out. Every answer comes from the spec's fake server.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { HealthPage } from "@/components/health/HealthPage";
import { useHealthStatus } from "@/components/health/health-status";
import { BotListDrawerProvider, useBotListDrawer } from "@/components/OpenBotListButton";
import { Sidebar } from "@/components/Sidebar";
import { setLocale } from "@/lib/i18n";
import { StoreProvider, useStore } from "@/state/store";
import "@/styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.skin = query.get("skin") ?? "dark";

function Page() {
  const { state, dispatch } = useStore();
  const health = useHealthStatus();
  const drawer = useBotListDrawer(true);
  useEffect(() => { dispatch({ type: "showHealth" }); }, [dispatch, state.hydrated]);
  Object.assign(window, { opened: () => ({ settings: state.appSettingsOpen ? state.appSettingsSection : null, view: state.activeView }) });
  return (
    <BotListDrawerProvider value={drawer.control}><div className="flex h-full flex-col bg-app text-ink">
      <div className="relative flex min-h-0 flex-1">
        {!query.has("noside") && <Sidebar open={drawer.drawerOpen} onClose={drawer.closeDrawer} health={health} />}
        <HealthPage onOpenNeedsYou={() => undefined} onLeave={() => dispatch({ type: "showToday" })} />
      </div>
    </div></BotListDrawerProvider>
  );
}
void setLocale(query.get("lang") ?? "en").then(() => createRoot(document.getElementById("root")!).render(<StoreProvider><Page /></StoreProvider>));
