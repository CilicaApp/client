/**
 * The share page: `<server>/shared/<link id>#<secret>`, a shared note opened without an account
 * (docs/sync/server-api.md › Links, without an account). The same build as the web editor with its
 * own root: no account, no vault, nothing kept once the page closes.
 *
 * It opens the link (a link turned off says so plainly), asks someone editing for the name others
 * see, then shows the note in the app's editor, read-only for a view link. "Open in Cilica" hands
 * the same link to the desktop app, and "Report this link" tells whoever runs the server.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { setNonce } from "get-nonce";
import { Flag, Link2Off, RotateCw, SquareArrowOutUpRight } from "lucide-react";
import { MotionConfig } from "motion/react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { os, styleNonce } from "@/app/platform";
import { createQueryClient } from "@/app/queryClient";
import { type Collaborator, editingLine, presenceLabel } from "@/features/collab";
import {
  appLink,
  type LinkAddress,
  type SharedLink,
  type SharedLinkNote,
} from "@/ipc/web/link/link";
import { Toaster } from "@/lib/toast";
import {
  Button,
  CanvasBandLayout,
  CanvasSheet,
  Chip,
  Crumb,
  Field,
  PageColumn,
  PresenceBar,
  SceneArt,
  ScrollArea,
  SetupBand,
  SetupField,
  SetupFieldRow,
  SetupFrame,
  SetupNote,
  SetupStep,
  SetupSteps,
  Spinner,
  TitleInput,
  Toolbar,
  TooltipProvider,
  WindowFrame,
} from "@/ui";
import { ReportDialog } from "./ReportDialog";
import { SharedNoteEditor } from "./SharedNoteEditor";
import { useSharedLink } from "./useSharedLink";

// Dialogs lock scrolling with a <style> element, which needs the page's style nonce
if (styleNonce) setNonce(styleNonce);

const queryClient = createQueryClient();

export function SharedLinkApp() {
  // The page's look, as the editor's theme controller sets it, without any settings to read
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.os = os;
    root.dataset.material = "opaque";
    root.dataset.noteFont = "sans";
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user" nonce={styleNonce}>
        <TooltipProvider>
          <SharedLinkPage />
          <Toaster />
        </TooltipProvider>
      </MotionConfig>
    </QueryClientProvider>
  );
}

/** What the page shows, by where opening the link stands. */
function SharedLinkPage() {
  const { link, state, address } = useSharedLink();
  switch (state.type) {
    case "opening":
      return (
        <Gate title="Shared note">
          <SetupStep id="opening" status="active" title="Opening the note" summary="">
            <p className="nt-signin-wait">
              <Spinner />
              Checking the link…
            </p>
          </SetupStep>
        </Gate>
      );
    case "incomplete":
      return (
        <Gate title="Shared note">
          <SetupStep
            id="incomplete"
            status="active"
            title="This link is incomplete"
            summary=""
            description="Part of the link is missing, so the note can't be opened. Copy the whole link again, or ask whoever shared it to send it again."
          />
        </Gate>
      );
    case "off":
      return (
        <Gate title="Shared note">
          <SetupStep
            id="off"
            status="active"
            title="This link was turned off"
            summary=""
            description="Whoever shared this note turned the link off, so it doesn't open any more. Ask them for a new link if you still need it."
          >
            <SetupNote>
              <Chip icon={Link2Off}>Link off</Chip>
            </SetupNote>
          </SetupStep>
        </Gate>
      );
    case "problem":
      return (
        <Gate title="Shared note">
          <SetupStep
            id="problem"
            status="active"
            title="The note couldn't open"
            summary=""
            description={state.message}
            actions={
              <Button variant="primary" icon={RotateCw} onClick={() => location.reload()}>
                Try again
              </Button>
            }
          />
        </Gate>
      );
    case "needs_name":
      return link ? <NameStep link={link} ownerName={state.ownerName} /> : null;
    case "open":
      return link && address ? <OpenNote link={link} note={state.note} address={address} /> : null;
  }
}

/** The scene every screen before the note sits on. */
function Gate({ title, children }: { title: string; children: ReactNode }) {
  const [ready, setReady] = useState(false);
  // Rise the art in once the first frame is on screen
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 30);
    return () => clearTimeout(timer);
  }, []);
  return (
    <SetupFrame
      phase="steps"
      ready={ready}
      art={<SceneArt />}
      band={<SetupBand start={<span />} title={title} />}
    >
      <SetupSteps>{children}</SetupSteps>
    </SetupFrame>
  );
}

/** An editing link: the name others in the note see, before it opens. */
function NameStep({ link, ownerName }: { link: SharedLink; ownerName: string }) {
  const [name, setName] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) void link.open(name);
  };
  return (
    <Gate title="Shared note">
      <SetupStep
        id="name"
        status="active"
        title={ownerName ? `${ownerName} shared a note with you` : "A note was shared with you"}
        summary=""
        description="You can edit it with anyone else who has the link. Say who you are first."
      >
        <form onSubmit={submit}>
          <SetupField label="Your name, shown to others in this note" htmlFor="guest-name">
            <SetupFieldRow>
              <Field
                id="guest-name"
                autoFocus
                autoComplete="name"
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <Button type="submit" variant="primary" disabled={!name.trim()}>
                Open the note
              </Button>
            </SetupFieldRow>
          </SetupField>
        </form>
        <SetupNote>
          Nothing about you is kept in this browser. Close the page and you're gone.
        </SetupNote>
      </SetupStep>
    </Gate>
  );
}

/** The note itself, with who else is here, Open in Cilica and Report this link. */
function OpenNote({
  link,
  note,
  address,
}: {
  link: SharedLink;
  note: SharedLinkNote;
  address: LinkAddress;
}) {
  const [title, setTitle] = useState(note.title);
  const [reporting, setReporting] = useState(false);
  const [people, setPeople] = useState<Collaborator[]>([]);
  const onPeople = useCallback((next: Collaborator[]) => setPeople(next), []);

  // A title changed elsewhere shows here
  useEffect(() => setTitle(note.title), [note.title]);

  const owner = note.ownerName || "Someone";
  return (
    <WindowFrame>
      <CanvasSheet>
        <CanvasBandLayout
          start={<Crumb parts={[`Shared by ${owner}`]} />}
          end={
            <Toolbar>
              {people.length > 0 && (
                <PresenceBar
                  people={people.map((person) => ({
                    key: String(person.clientId),
                    name: person.name,
                    color: person.colorIndex,
                    label: presenceLabel(person),
                  }))}
                  line={editingLine(people)}
                />
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={SquareArrowOutUpRight}
                onClick={() => window.location.assign(appLink(address))}
              >
                Open in Cilica
              </Button>
              <Button variant="ghost" size="sm" icon={Flag} onClick={() => setReporting(true)}>
                Report this link
              </Button>
            </Toolbar>
          }
        />
        <ScrollArea>
          <PageColumn>
            <article className="nt-note">
              <TitleInput
                readOnly={!note.canEdit}
                value={title}
                onChange={setTitle}
                onCommit={(value) => link.rename(value)}
              />
              {!note.canEdit && (
                <div className="nt-note-meta">
                  <Chip>View only</Chip>
                </div>
              )}
              {note.noteId ? (
                <SharedNoteEditor
                  link={link}
                  note={{ ...note, noteId: note.noteId }}
                  onPeople={onPeople}
                />
              ) : (
                <p className="nt-faint">This note is empty.</p>
              )}
            </article>
          </PageColumn>
        </ScrollArea>
      </CanvasSheet>
      <ReportDialog
        open={reporting}
        onOpenChange={setReporting}
        onReport={(reason, details, includeKey) => link.report(reason, details, includeKey)}
      />
    </WindowFrame>
  );
}
