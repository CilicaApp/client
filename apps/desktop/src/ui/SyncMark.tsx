import { CloudAlert, CloudCheck, CloudOff, CloudUpload, type LucideIcon } from "lucide-react";
import { cn } from "./cn";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";

export type SyncMarkState = "synced" | "syncing" | "offline" | "problem";

const GLYPH: Record<SyncMarkState, LucideIcon> = {
  synced: CloudCheck,
  syncing: CloudUpload,
  offline: CloudOff,
  problem: CloudAlert,
};

/**
 * The one quiet place sync shows itself: a 16px cloud at the end of a sidebar row, in `ink-3`
 * (warning when something needs the person), with what it means in its tooltip and for screen
 * readers. Never animated, never a popup.
 */
export function SyncMark({ state, label }: { state: SyncMarkState; label: string }) {
  return (
    <Tooltip label={label} side="top">
      <span className={cn("nt-sync-mark", state === "problem" && "nt-sync-mark-problem")}>
        <Icon icon={GLYPH[state]} size="sm" />
        <span className="nt-sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}
