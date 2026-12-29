// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Cloud, Laptop, Loader2, Plus } from "lucide-react";
import { Menu, MenuRow } from "../ui/Menu";
import { t } from "@/lib/i18n";

export default function WorkspaceMenu({ cloudView, pair, opening, status, issue, onComputer, onCloud, retry }: {
  cloudView: boolean; pair: boolean; opening: boolean; status: string; issue: string;
  onComputer(): void; onCloud(): void; retry(): void;
}) {
  const Icon = opening ? Loader2 : cloudView ? Cloud : Laptop;
  const label = t(cloudView ? "ux.face-shell.cloud" : "ux.face-shell.computer");
  return (
    <Menu align="right" label={t("ux.face-shell.workspace")} title={status || undefined}
      trigger={props => <button {...props} type="button" className="sb-home-cell" title={status || label} aria-label={status ? `${label} · ${status}` : label}>
        <Icon size={18} aria-hidden="true" className={opening ? "animate-spin" : cloudView ? "text-success" : undefined} />
        {issue && <i className="absolute right-0 top-0 size-[8px] rounded-full bg-danger" />}
      </button>}>
      <MenuRow label={t("ux.face-shell.computer")} icon={Laptop} chosen={!cloudView} onSelect={onComputer} />
      <MenuRow label={t(pair ? "ux.face-shell.setup" : "ux.face-shell.cloud")} icon={pair ? Plus : Cloud} chosen={cloudView} onSelect={onCloud} />
      {issue && <MenuRow label={t("ux.face-shell.retry")} onSelect={retry} />}
    </Menu>
  );
}
