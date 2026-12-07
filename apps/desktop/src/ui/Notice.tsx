/**
 * Something to know, on a soft status ground; status is never colour alone, so each tone has its
 * own icon. `Notice` is a short note inside a surface (a dialog, a share panel). `Banner` stands
 * on the page above what it is about: the trust note above a server's sign-in, a warning while
 * one device holds the only keys, the confirmation once sync is set up (with a pixel
 * illustration, a tick that draws itself, and a way to dismiss it).
 */
import { CircleCheck, Info, type LucideIcon, TriangleAlert, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn";
import { DrawnCheck, Icon } from "./Icon";
import { IconButton } from "./IconButton";
import { PixelArt, type PixelArtName } from "./PixelArt";

type Tone = "info" | "warning" | "success";

const TONE_ICON: Record<Tone, LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  success: CircleCheck,
};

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
      <Icon icon={icon ?? TONE_ICON[tone]} size="sm" />
      <div className="nt-notice-body">{children}</div>
      {action && <div className="nt-notice-action">{action}</div>}
    </div>
  );
}

/**
 * A page-level note on its own soft ground. Leads with the tone's icon, or `art` (a pixel
 * illustration) when it marks a moment. A `title` goes in bold above the text; on `success` it
 * leads with a tick that draws itself. `action` sits under the text; `onDismiss` adds a close
 * button in the corner.
 */
export function Banner({
  tone = "info",
  icon,
  art,
  title,
  action,
  onDismiss,
  className,
  children,
}: {
  tone?: Tone;
  /** Replaces the tone's own icon. */
  icon?: LucideIcon;
  /** A pixel illustration in place of the icon. */
  art?: PixelArtName;
  title?: ReactNode;
  /** Buttons under the text. */
  action?: ReactNode;
  onDismiss?: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn("nt-banner", `nt-banner-${tone}`, art && "nt-banner-art", className)}
      role={tone === "success" ? "status" : "note"}
    >
      {art ? (
        <PixelArt name={art} size="card" />
      ) : (
        <Icon icon={icon ?? TONE_ICON[tone]} className="nt-banner-icon" />
      )}
      <div className="nt-banner-body">
        {title && (
          <div className="nt-banner-title">
            {tone === "success" && <DrawnCheck size="sm" />}
            {title}
          </div>
        )}
        {children && <div className="nt-banner-text">{children}</div>}
        {action && <div className="nt-banner-action">{action}</div>}
      </div>
      {onDismiss && (
        <IconButton icon={X} label="Dismiss" className="nt-banner-dismiss" onClick={onDismiss} />
      )}
    </div>
  );
}
