/** The Share button in a note's title band, and the share dialog it opens. */
import { Users } from "lucide-react";
import { useState } from "react";
import { Button } from "@/ui";
import { ShareDialog } from "./ShareDialog";

export function ShareButton({
  noteId,
  title,
  shared,
}: {
  noteId: string;
  title: string;
  shared: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        icon={Users}
        iconMotion="users"
        className="nt-share-btn"
        aria-label={shared ? "Shared: see who has access" : "Share this note"}
        onClick={() => setOpen(true)}
      >
        <span className="nt-share-btn-text">{shared ? "Shared" : "Share"}</span>
      </Button>
      <ShareDialog noteId={noteId} title={title} open={open} onOpenChange={setOpen} />
    </>
  );
}
