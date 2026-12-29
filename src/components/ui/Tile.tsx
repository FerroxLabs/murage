// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tile: one page or subject with the one fact worth knowing, as on the Overview page in Settings. The whole tile opens it. A tile
// whose fact cannot be read shows its name only, never a guess.
import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import type { Tone } from "./Badge";
import { Lead, Row, Rows } from "./Row";
import "./look-more.css";

export interface TileProps {
  icon: LucideIcon;
  tone?: Tone;
  title: string;
  fact?: ReactNode;
  /** A Badge or BotFaces. */
  trail?: ReactNode;
  onOpen: () => void;
}

export function Tile({ icon, tone, title, fact, trail, onOpen }: TileProps) {
  return <Row wrap lead={<Lead icon={icon} tone={tone} />} title={title} meta={fact} onOpen={onOpen} trail={<>{trail}<ChevronRight aria-hidden="true" className="lk-ico lk-flip" /></>} />;
}

/** The grid round Tiles: as many side by side as fit. */
export function TileGrid({ label, children }: { label: string; children: ReactNode }) {
  return <div className="lk-tilegrid"><Rows tiles label={label}>{children}</Rows></div>;
}
