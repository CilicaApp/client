/**
 * The dialog over open notes when this browser's keys need the person (see `keysPrompt.ts`): it
 * says what happened and offers the way on, all in the page. Unlocking again, continuing after a
 * start-over or checking again settles the encryption status, and the dialog goes once it's
 * ready; signing in again is the one step that leaves the page. It can't be dismissed: the notes
 * behind it don't sync until it's done.
 */
import { LogIn, LogOut, RotateCw } from "lucide-react";
import { EncryptionProblem, EncryptionFlow as Flow } from "@/features/account/EncryptionFlow";
import { useAccountStatus, useSignOut } from "@/features/account/hooks";
import { useEncryptionFlow } from "@/features/account/useEncryption";
import { toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { goSignIn } from "@/ipc/web/signIn";
import {
  Button,
  DialogActions,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  PixelArt,
} from "@/ui";
import { keysPrompt } from "./keysPrompt";

export function KeysDialog({ status }: { status: EncryptionStatus }) {
  const flow = useEncryptionFlow();
  const signOut = useSignOut();
  const account = useAccountStatus().data;
  const server = account?.type === "signed_in" ? account.connection.server_name : "the server";
  const view = keysPrompt(status, { server, keyOnScreen: Boolean(flow.recoveryKey) });
  if (!view) return null;
  const { action } = view;
  const failed = flow.checkAgain.isError ? toAppError(flow.checkAgain.error).message : null;

  return (
    <DialogRoot open onOpenChange={() => {}}>
      <DialogSurface className="nt-art-dialog">
        <div className="nt-art-dialog-head">
          <PixelArt name={view.art} size="md" />
          <DialogTitle>{view.title}</DialogTitle>
        </div>
        <DialogDescription>{view.line}</DialogDescription>
        {action.type === "flow" && <Flow status={status} flow={flow} size="sm" />}
        {failed && <EncryptionProblem>{failed}</EncryptionProblem>}
        <DialogActions>
          {view.signOut && (
            <Button
              variant="ghost"
              icon={LogOut}
              loading={signOut.isPending}
              onClick={() => signOut.mutate()}
            >
              Sign out
            </Button>
          )}
          {action.type === "sign_in" && (
            <Button variant="primary" icon={LogIn} onClick={goSignIn}>
              Sign in again
            </Button>
          )}
          {action.type === "check" && (
            <Button
              variant="primary"
              icon={RotateCw}
              loading={flow.checkAgain.isPending}
              onClick={() => flow.checkAgain.mutate()}
            >
              {action.label}
            </Button>
          )}
        </DialogActions>
      </DialogSurface>
    </DialogRoot>
  );
}
