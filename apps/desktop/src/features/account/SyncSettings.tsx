/**
 * Settings › Account and sync, once this computer can unlock the account's notes: the Sync
 * group's rows after encryption. How sync is going and when it last finished (with Sync now),
 * storage used against the plan's limit, and Back up recordings for this computer.
 */

import { CircleCheck, RefreshCw, TriangleAlert } from "lucide-react";
import { can } from "@/app/platform";
import { Button, Chip, Progress, SettingsRow, SkeletonText, Switch } from "@/ui";
import { storageFraction, storageLine, syncStatusRow } from "./sync";
import { useBackUpRecordings, useSyncNow, useSyncOverview } from "./useSync";

/** What sync does with your notes, under the Sync group once this computer is unlocked. */
export const SYNC_FOOTER =
  "Everything is encrypted on this computer before it's sent. The server stores it but can't read it.";

export function SyncRows() {
  const { data: overview, isError } = useSyncOverview();
  const syncNow = useSyncNow();
  const backUp = useBackUpRecordings();

  if (!overview) {
    return (
      <SettingsRow
        label={isError ? "Cilica couldn't read how sync is going" : "Checking sync…"}
        description={isError ? "Open this page again in a moment." : <SkeletonText lines={1} />}
      />
    );
  }
  const row = syncStatusRow(overview);
  const storage = storageLine(overview);
  const fraction = storageFraction(overview);
  const syncing = overview.status.type === "syncing";

  return (
    <>
      <SettingsRow
        label={
          <span className="nt-settings-label-chips">
            Sync
            <Chip
              tone={row.tone}
              icon={
                row.tone === "success"
                  ? CircleCheck
                  : row.tone === "warning"
                    ? TriangleAlert
                    : undefined
              }
            >
              {row.label}
            </Chip>
          </span>
        }
        description={row.description}
        control={
          overview.status.type === "off" ? null : (
            <Button
              size="sm"
              icon={RefreshCw}
              loading={syncing || syncNow.isPending}
              onClick={() => syncNow.mutate()}
            >
              Sync now
            </Button>
          )
        }
      />
      {storage && (
        <SettingsRow
          label="Storage"
          description="What your account keeps on the server, encrypted. Images and backed-up recordings count toward it."
          control={<span className="t-callout">{storage}</span>}
        >
          {fraction !== null && <Progress value={fraction} label={`Storage used: ${storage}`} />}
        </SettingsRow>
      )}
      {can.record && (
        <SettingsRow
          id="back-up-recordings-label"
          label="Back up recordings"
          description="Also send this computer's meeting recordings, so they're on your other devices and kept if this one is lost. They're large and count toward your storage. Notes and transcripts sync either way."
          control={
            <Switch
              aria-labelledby="back-up-recordings-label"
              checked={overview.back_up_recordings}
              disabled={backUp.isPending}
              onCheckedChange={(on) => backUp.mutate(on)}
            />
          }
        />
      )}
    </>
  );
}
