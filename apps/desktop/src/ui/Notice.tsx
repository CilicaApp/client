/**
 * A short note inside a surface (a dialog, a settings group): something to know before acting.
 * `warning` takes the warning triangle, `info` the info circle; status is never colour alone.
 */
import { Info, type LucideIcon, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn";
import { Icon } from "./Icon";

export function Notice({
  tone = "info",
  icon,
  action,
  className,
  children,
}: {
  tone?: "info" | "warning";
  /** Replaces the tone's own icon. */
  icon?: LucideIcon;
  /** A button at the end. */
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("nt-notice", `nt-notice-${tone}`, className)} role="note">
      <Icon icon={icon ?? (tone === "warning" ? TriangleAlert : Info)} size="sm" />
      <div className="nt-notice-body">{children}</div>
      {action && <div className="nt-notice-action">{action}</div>}
    </div>
  );
}
