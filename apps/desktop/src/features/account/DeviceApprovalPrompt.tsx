/**
 * "Allow Neo's iPad?": a new device asking to join the account, shown on the devices that can
 * approve it. The person compares the pairing code with the one on the new device and says the
 * codes match before Allow is offered; Deny is always there. Closing it leaves the request
 * waiting (it ends by itself after 10 minutes). Mounted once in the main window.
 */
import { Dialog } from "radix-ui";
import { useState } from "react";
import { toAppError } from "@/ipc/client";
import { toast } from "@/lib/toast";
import { Button, DialogActions, DialogSurface } from "@/ui";
import { platformName } from "./encryption";
import { useAnswerDevice, useDeviceApprovals } from "./useEncryption";

export function DeviceApprovalPrompt() {
  const { data: requests = [] } = useDeviceApprovals();
  const { approve, deny } = useAnswerDevice();
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [matched, setMatched] = useState<string | null>(null);
  const request = requests.find((r) => !dismissed.includes(r.id));
  if (!request) return null;

  const close = () => {
    setDismissed((ids) => [...ids, request.id]);
    setMatched(null);
  };
  const failed = (verb: string) => (error: unknown) =>
    toast.error(`Cilica did not ${verb} ${request.name}`, {
      description: toAppError(error).message,
    });
  const codesMatch = matched === request.id;

  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <DialogSurface>
        <Dialog.Title>Allow {request.name}?</Dialog.Title>
        <Dialog.Description asChild>
          <p>
            {request.name} ({platformName(request.platform)}) is asking to join your account. Allow
            it only if it's yours and it shows this code:
          </p>
        </Dialog.Description>
        <output
          className="nt-signin-code"
          aria-label={`Code ${request.pairing_code.split("").join(" ")}`}
        >
          {request.pairing_code}
        </output>
        <p className="nt-signin-hint">
          {codesMatch
            ? `Allowing it gives ${request.name} the keys to read your notes.`
            : "If the codes don't match, deny it. Someone may be trying to read your notes."}
        </p>
        <DialogActions>
          <Button
            variant="secondary"
            loading={deny.isPending}
            onClick={() =>
              deny.mutate(request.id, {
                onSuccess: () => toast(`Denied ${request.name}`),
                onError: failed("deny"),
              })
            }
          >
            Deny
          </Button>
          {codesMatch ? (
            <Button
              variant="primary"
              loading={approve.isPending}
              onClick={() =>
                approve.mutate(request.id, {
                  onSuccess: () => toast.success(`${request.name} can now open your notes`),
                  onError: failed("allow"),
                })
              }
            >
              Allow {request.name}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => setMatched(request.id)}>
              The codes match
            </Button>
          )}
        </DialogActions>
      </DialogSurface>
    </Dialog.Root>
  );
}
