/** The Share button in a note's title band: an icon, like More beside it, that opens the share panel. */
import { Users } from "lucide-react";
import { useState } from "react";
import { IconButton, Popover, PopoverTrigger } from "@/ui";
import { SharePanel } from "./SharePanel";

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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton
          icon={Users}
          iconMotion="users"
          label={shared ? "Shared: see who has access" : "Share"}
          className="nt-share-btn"
          data-shared={shared ? "" : undefined}
        />
      </PopoverTrigger>
      <SharePanel noteId={noteId} title={title} onClose={() => setOpen(false)} />
    </Popover>
  );
}
