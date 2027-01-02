// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// The real project top bar (ProjectHeader) with fixture data, for topbar-narrow.human.spec.ts. The page lays out a
// desktop window the way the app does: the pinned sidebar, the chat column and the open right panel side by side, the
// column clipped like #root (styles.css overflow: clip). The query string sets the widths.
import "../styles.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { StoreProvider, type Bot, type Group } from "@/state/store";
import type { ProjectRead } from "@/lib/project-client";
import { PROJECT_ICON, ProjectHeader, ProjectSidePanel, type ProjectPanelTab } from "@/components/ProjectPage";

const query = new URLSearchParams(location.search);
const sidebar = Number(query.get("sidebar") ?? 320), panel = Number(query.get("panel") ?? 320);
const members = [{ id: "b1", name: "Ember Fixture" }, { id: "b2", name: "Draft Partner" }, { id: "b3", name: "Review Partner" }] as Bot[];
const group = {
  id: "g1", bulletin: "", name: "Quarterly Fixture Project", cwd: "/fixture/work/quarterly-fixture-project-folder", threadId: "t1", working: true,
  tasks: [{ threadId: "t1", title: "Main" }], defaultResponder: { kind: "member", botId: "b1" },
} as unknown as Group;
const project = { settings: { leadBotId: "b1", runState: "running" }, strip: { needsYou: 0 } } as unknown as ProjectRead;
// GroupView passes Call as a tool and Find as a thread action.
const tools = <button type="button" className={PROJECT_ICON} aria-label="Call">C</button>;

function Fixture() {
  const [tab, setTab] = useState<ProjectPanelTab>("threads");
  return <div className="flex h-screen bg-app text-ink">
    <div aria-hidden="true" style={{ width: sidebar, flex: "none" }} />
    <main id="column" className="min-w-0 flex-1" style={{ overflow: "clip" }}>
      <ProjectHeader group={group} project={project} members={members} panelOpen={true} onSettings={() => {}} onContext={() => setTab("context")} onTogglePanel={() => {}} tools={tools} onFind={() => {}} />
    </main>
    <div className="flex" style={{ width: panel, flex: "none" }}>
      <ProjectSidePanel group={group} project={project} members={members} tab={tab} onTab={setTab} overlay={false} onClose={() => {}} onSettings={() => {}} />
    </div>
  </div>;
}

createRoot(document.getElementById("root")!).render(<StoreProvider><Fixture /></StoreProvider>);
