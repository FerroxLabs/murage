// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ComponentPropsWithRef } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import "./look.css";
import "./look-more.css";

type Press = ComponentPropsWithRef<"button">;

export function Pill({ children, className, ...props }: Press) {
  return <button type="button" {...props} className={cn("lk-pill", className)}>{children}<ChevronDown size={14} aria-hidden="true" /></button>;
}

export function ToolButton({ icon: Icon, children, className, ...props }: Press & { icon: LucideIcon }) {
  return <button type="button" {...props} className={cn("lk-tool", className)}><Icon size={16} aria-hidden="true" />{children}</button>;
}

export function Trough({ className, ...props }: ComponentPropsWithRef<"div">) {
  return <div role="group" {...props} className={cn("lk-trough", className)} />;
}
