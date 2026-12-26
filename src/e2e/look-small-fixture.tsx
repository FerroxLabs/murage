// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page look-allchats and look-teammap drive: the real sidebar and the real page on the real store, laid out as App.tsx
// lays them out. Every answer comes from look-small-harness.ts.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AllChatsPage } from "@/components/AllChatsPage";
import { BotListDrawerProvider, useBotListDrawer } from "@/components/OpenBotListButton";
import { Sidebar } from "@/components/Sidebar";
import { TeamMapPage } from "@/components/TeamMapPage";
import { setLocale } from "@/lib/i18n";
import { StoreProvider, useStore } from "@/state/store";
import "@/styles.css";

const query = new URLSearchParams(location.search);
const team = query.get("page") === "team";
document.documentElement.dataset.skin = query.get("skin") ?? "dark";

function Page() {
  const { state, dispatch } = useStore();
  const drawer = useBotListDrawer(true);
  useEffect(() => { dispatch(team ? { type: "showTeamMap" } : { type: "showAllChats" }); }, [dispatch]);
  Object.assign(window, { opened: () => ({ view: state.activeView, selected: state.selectedId }) });
  return (
    <BotListDrawerProvider value={drawer.control}><div className="flex h-full flex-col bg-app text-ink">
      <div className="relative flex min-h-0 flex-1">
        {!query.has("noside") && <Sidebar open={drawer.drawerOpen} onClose={drawer.closeDrawer} health={{ level: "unknown", line: "" }} />}
        {team ? <TeamMapPage /> : <AllChatsPage onClose={() => dispatch({ type: "closeAllChats" })} />}
      </div>
    </div></BotListDrawerProvider>
  );
}
void setLocale(query.get("lang") ?? "en").then(() => createRoot(document.getElementById("root")!).render(<StoreProvider><Page /></StoreProvider>));
