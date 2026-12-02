/**
 * The share page: `<server>/shared/<link id>#<secret>`, a shared note opened without an account
 * (docs/sync/server-api.md › Links, without an account). The same build as the web editor with its
 * own root: no account, no vault, nothing kept once the page closes.
 *
 * It opens the link (a link turned off says so plainly), asks someone editing for the name others
 * see, then shows the note in the app's editor, read-only for a view link. Before the note, each
 * screen is a browser page of one kind (ScenePage): a wait while the note is decrypted, stops for a
 * link that's incomplete or turned off, a fault when it can't open, and an ask for the name. "Open in Cilica" hands
 * the same link to the desktop app.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { setNonce } from "get-nonce";
import { RotateCw, SquareArrowOutUpRight } from "lucide-react";
import { MotionConfig } from "motion/react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { os, styleNonce } from "@/app/platform";
import { createQueryClient } from "@/app/queryClient";
import {
  type Collaborator,
  editingLine,
  presenceLabel,
} from "@/features/collab";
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
  DecryptLoader,
  faultDetails,
  Crumb,
  Field,
  PageColumn,
  PresenceBar,
  SceneDetails,
  SceneMessage,
  ScenePage,
  SceneWait,
  ScrollArea,
  SetupField,
  SetupFieldRow,
  SetupNote,
  SetupStep,
  TitleInput,
  Toolbar,
  TooltipProvider,
  WindowFrame,
} from "@/ui";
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
        <ScenePage kind="wait" title="Opening…">
          <SceneWait
            loader={<DecryptLoader art="note" />}
            title="Opening the note"
            line="It's decrypted here, in this browser. The server can't read it."
          />
        </ScenePage>
      );
    case "incomplete":
      return (
        <ScenePage kind="stop" title="Link incomplete">
          <SceneMessage
            art="linkOff"
            title="Part of this link is missing"
            actions={<GoHome />}
          >
            So the note can't be opened. Copy the whole link again, or ask
            whoever shared it to send it again.
          </SceneMessage>
        </ScenePage>
      );
    case "off":
      return (
        <ScenePage kind="stop" title="Link turned off">
          <SceneMessage
            art="linkOff"
            title="This link was turned off"
            actions={<GoHome />}
          >
            Whoever shared this note turned the link off, so it doesn't open any
            more. Ask them for a new link if you still need it.
          </SceneMessage>
        </ScenePage>
      );
    case "problem":
      return (
        <ScenePage kind="fault" title="Couldn't open">
          <SceneMessage
            art="browserOff"
            title="The note couldn't open"
            actions={
              <Button
                variant="primary"
                icon={RotateCw}
                onClick={() => location.reload()}
              >
                Try again
              </Button>
            }
            details={<SceneDetails rows={faultDetails()} />}
          >
            {state.message}
          </SceneMessage>
        </ScenePage>
      );
    case "needs_name":
      return link ? <NameStep link={link} ownerName={state.ownerName} /> : null;
    case "open":
      return link && address ? (
        <OpenNote link={link} note={state.note} address={address} />
      ) : null;
  }
}

/** The way out of a link that can't open: this server's front page. */
function GoHome() {
  return (
    <Button variant="secondary" onClick={() => location.assign("/")}>
      Go to {location.host}
    </Button>
  );
}

/** An editing link: the name others in the note see, before it opens. */
function NameStep({
  link,
  ownerName,
}: {
  link: SharedLink;
  ownerName: string;
}) {
  const [name, setName] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) void link.open(name);
  };
  return (
    <ScenePage kind="ask" title="Shared note">
      <SetupStep
        id="name"
        status="active"
        title={
          ownerName
            ? `${ownerName} shared a note with you`
            : "A note was shared with you"
        }
        summary=""
        description="You can edit it with anyone else who has the link. Say who you are first."
      >
        <form onSubmit={submit}>
          <SetupField
            label="Your name, shown to others in this note"
            htmlFor="guest-name"
          >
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
          Nothing about you is kept in this browser. Close the page and you're
          gone.
        </SetupNote>
      </SetupStep>
    </ScenePage>
  );
}

/** The note itself, with who else is here and Open in Cilica. */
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
    </WindowFrame>
  );
}
