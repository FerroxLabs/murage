// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRoot } from "react-dom/client";
import { Composer } from "@/components/Composer";
import { setLocale } from "@/lib/i18n";
import { StoreProvider, useStore } from "@/state/store";
import "@/styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.skin = query.get("skin") ?? "dark";
function Chat() {
  const { state } = useStore();
  const bot = state.bots[0];
  return <main className="flex h-full flex-col justify-end bg-app text-ink">
    <div className="relative isolate mx-auto w-full max-w-3xl">
      {bot && state.config && state.instances.length > 0 && <Composer bot={bot} />}
    </div>
  </main>;
}
void setLocale(query.get("lang") ?? "en").then(() => createRoot(document.getElementById("root")!).render(<StoreProvider><Chat /></StoreProvider>));
