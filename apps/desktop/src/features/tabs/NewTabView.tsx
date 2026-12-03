/**
 * A New tab (⌘T): a search that stays put. Type to find a note by title or by what it says;
 * when no note has that title, Enter makes one. With nothing typed it lists recent notes,
 * Recently closed and Earlier, so the + button is never needed.
 */
import { Clock, FilePlus2, FileText, Mic, NotebookPen, RotateCcw, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatAccelerator } from "@/app/keybinds";
import { isMac } from "@/app/platform";
import { openNote } from "@/app/router";
import { useCategories, useCreateNamedNote, useNotes } from "@/features/notes/hooks";
import { useFindNotes } from "@/features/palette/hooks";
import { createOffer, titleMatches } from "@/features/palette/titles";
import { CanvasBand } from "@/features/shell/CanvasBand";
import { displayTitle, relativeDate } from "@/lib/format";
import {
  Excerpt,
  Highlight,
  PaletteGroup,
  PaletteInput,
  PaletteItem,
  PaletteList,
  PaletteRoot,
  ScrollArea,
  ViewLayer,
} from "@/ui";
import * as M from "./model";
import { useTabs } from "./store";
import { useDescribeTabs } from "./useTabView";

export function NewTabView() {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { data: notes = [] } = useNotes();
  const { data: categories = [] } = useCategories();
  const create = useCreateNamedNote();
  const desk = useTabs((s) => M.deskOf(s));
  const closed = useTabs((s) => s.closed);
  const describe = useDescribeTabs();
  const q = query.trim();
  const search = useFindNotes(q ? { text: q, trash: "exclude" } : null, 12);
  const categoryName = (id: string | null) => categories.find((c) => c.id === id)?.name ?? "Notes";

  useEffect(() => {
    input.current?.focus();
  }, []);

  const byTitle = useMemo(() => {
    if (!q) return [...notes].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 6);
    return titleMatches(notes, q).slice(0, 8);
  }, [notes, q]);
  const shown = new Set(byTitle.map((n) => n.id));
  const bodyHits = q
    ? (search.data ?? [])
        .filter((h) => !h.note.deleted_at && h.source !== "title" && !shown.has(h.note.id))
        .slice(0, 5)
    : [];
  const offer = createOffer(notes, q);
  const earlier = useMemo(() => describe(desk.earlier.map((s) => s.tab)), [describe, desk.earlier]);
  const recent = useMemo(() => describe(closed.slice(0, 5).map((c) => c.tab)), [describe, closed]);

  return (
    <ViewLayer>
      <CanvasBand start={<span className="nt-band-title">New tab</span>} back={false} />
      <ScrollArea>
        <div className="nt-newtab nt-palette">
          <PaletteRoot
            label="Find or make a note"
            shouldFilter={false}
            loop
            value={selected}
            onValueChange={setSelected}
            className="nt-newtab-search"
          >
            <PaletteInput
              ref={input}
              icon={Search}
              value={query}
              onValueChange={setQuery}
              placeholder="Find a note, or type a title to make one"
              escKeys={[]}
            />
            <PaletteList>
              {offer && (
                <PaletteGroup heading="New">
                  <PaletteItem
                    value="create"
                    selected={selected === "create"}
                    icon={FilePlus2}
                    hint={formatAccelerator("Enter", isMac).join("")}
                    onSelect={() => create.mutate({ title: offer, categoryId: null })}
                  >
                    Create note “{offer}”
                  </PaletteItem>
                </PaletteGroup>
              )}
              {byTitle.length + bodyHits.length > 0 && (
                <PaletteGroup heading={q ? "Notes" : "Recent notes"}>
                  {byTitle.map((note) => (
                    <PaletteItem
                      key={note.id}
                      value={`note:${note.id}`}
                      selected={selected === `note:${note.id}`}
                      icon={note.kind === "meeting" ? Mic : FileText}
                      hint={`${categoryName(note.category_id)} · ${relativeDate(note.updated_at)}`}
                      onSelect={() => openNote(note.id)}
                    >
                      <Highlight text={displayTitle(note.title)} query={q} />
                    </PaletteItem>
                  ))}
                  {bodyHits.map((hit) => (
                    <PaletteItem
                      key={`body:${hit.note.id}`}
                      value={`body:${hit.note.id}`}
                      selected={selected === `body:${hit.note.id}`}
                      icon={NotebookPen}
                      hint={categoryName(hit.note.category_id)}
                      onSelect={() =>
                        hit.source === "transcript"
                          ? openNote(hit.note.id, {
                              panel: "transcript",
                              atMs: hit.at_ms ?? undefined,
                            })
                          : openNote(hit.note.id)
                      }
                      sub={<Excerpt excerpt={hit.excerpt} />}
                    >
                      {displayTitle(hit.note.title)}
                    </PaletteItem>
                  ))}
                </PaletteGroup>
              )}
              {!q && recent.length > 0 && (
                <PaletteGroup heading="Recently closed">
                  {recent.map((t) => (
                    <PaletteItem
                      key={t.id}
                      value={`closed:${t.id}`}
                      selected={selected === `closed:${t.id}`}
                      icon={RotateCcw}
                      hint={t.category}
                      onSelect={() => {
                        const note = M.noteOf(t.tab);
                        if (note) openNote(note, { how: "work" });
                      }}
                    >
                      {t.title}
                    </PaletteItem>
                  ))}
                </PaletteGroup>
              )}
              {!q && earlier.length > 0 && (
                <PaletteGroup heading="Earlier">
                  {earlier.map((t) => (
                    <PaletteItem
                      key={t.id}
                      value={`earlier:${t.id}`}
                      selected={selected === `earlier:${t.id}`}
                      icon={Clock}
                      hint={t.category}
                      onSelect={() => {
                        const note = M.noteOf(t.tab);
                        if (note) openNote(note, { how: "work" });
                      }}
                    >
                      {t.title}
                    </PaletteItem>
                  ))}
                </PaletteGroup>
              )}
            </PaletteList>
          </PaletteRoot>
        </div>
      </ScrollArea>
    </ViewLayer>
  );
}
