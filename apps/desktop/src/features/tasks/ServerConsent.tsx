/**
 * The agreement before the Cilica server is handed a key to a task (server-plan §12): the key
 * opens every personal note, so it says plainly that the server can read them while the task
 * runs, what the task looks at, and that nothing it reads is kept. When the server's task runner
 * has a new key since this computer first saw it, it says that too and asks for an explicit OK.
 */
import { ShieldAlert } from "lucide-react";
import type { Category, RemoteTasksInfo, TaskScope } from "@/ipc/types";
import {
  Button,
  DialogActions,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  ThreadNotice,
} from "@/ui";
import { serverConsent } from "./runner";

export function ServerConsent({
  open,
  onOpenChange,
  taskName,
  scope,
  categories,
  info,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskName: string;
  scope: TaskScope;
  categories: readonly Category[];
  info: RemoteTasksInfo | undefined;
  onConfirm: () => void;
}) {
  const copy = serverConsent(taskName, scope, categories, info);
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogSurface>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription asChild>
            <p>
              {copy.lead} {copy.looks.before}
              {copy.looks.scope && <em>{copy.looks.scope}</em>}
              {copy.looks.after}
            </p>
          </DialogDescription>
          {copy.warning && (
            <ThreadNotice icon={ShieldAlert} tone="danger">
              {copy.warning}
            </ThreadNotice>
          )}
          <DialogActions>
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onOpenChange(false);
                onConfirm();
              }}
            >
              {copy.confirm}
            </Button>
          </DialogActions>
        </DialogSurface>
      )}
    </DialogRoot>
  );
}
