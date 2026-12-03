/**
 * Under a note, once it has any: its local graph (what it links to and what links to it, one or two steps out),
 * then the notes that link here, and the notes that name it without a link, each with Link.
 * Right-clicking a node opens it, and removes a link that was added without being written in the
 * text (an approved suggestion); links in the text are removed by editing the text.
 */
import { ChevronRight, Expand, Link2, Unlink } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useMemo, useState } from "react";
import { reducedTransition, springs } from "@/app/motion";
import { howFromClick, navigate, openGraph, openNote } from "@/app/router";
import { useCreateNamedNote } from "@/features/notes/hooks";
import { useNotePeek } from "@/features/notes/NotePeek";
import type { GraphNode, Mention } from "@/ipc/types";
import { displayTitle, plural } from "@/lib/format";
import { addedLinkKeys, linkKey } from "@/lib/links";
import {
  Button,
  Collapse,
  ContextMenuItem,
  ContextMenuSeparator,
  Graph,
  Icon,
  IconButton,
  SegmentedControl,
} from "@/ui";
import { OPEN_ACTION, toView } from "./graphModel";
import { useBacklinks, useLinkGraph, useLinkMention, useRemoveAddedLink } from "./hooks";

const DEPTHS = [
  { value: "1", label: "1 step" },
  { value: "2", label: "2 steps" },
] as const;

/** What opening a node does, as its menu says it. */
export function Connections({
  noteId,
  categoryId,
  bodyMd,
}: {
  noteId: string;
  categoryId: string | null;
  /** The note's Markdown, properties included: which of its links were added, not written. */
  bodyMd: string;
}) {
  const [depth, setDepth] = useState<"1" | "2">("1");
  const { data: graph } = useLinkGraph(noteId, Number(depth));
  const { data: backlinks } = useBacklinks(noteId);
  const [showUnlinked, setShowUnlinked] = useState(false);
  const link = useLinkMention();
  const create = useCreateNamedNote();
  const removeLink = useRemoveAddedLink(noteId);
  const added = useMemo(() => addedLinkKeys(bodyMd), [bodyMd]);
  const reduced = useReducedMotion();
  const view = useMemo(() => (graph ? toView(graph) : { nodes: [], edges: [] }), [graph]);
  const focusKey = graph && graph.focus !== null ? (graph.nodes[graph.focus]?.key ?? null) : null;
  const byKey = useMemo(
    () => new Map((graph?.nodes ?? []).map((n) => [n.key, n] as const)),
    [graph],
  );
  // Resting on a linked note shows its preview, as in the graph. Not the note you're in.
  const notePeek = useNotePeek();
  const peek = (key: string) => {
    const node = byKey.get(key);
    return node?.kind === "note" && node.note_id && node.note_id !== noteId
      ? notePeek(node.note_id)
      : null;
  };

  const linked = backlinks?.linked ?? [];
  const unlinked = backlinks?.unlinked ?? [];
  const connected = view.nodes.length > 1;
  // Hidden until there is something to show: a link, a tag or a mention.
  const visible = !!graph && !!backlinks && (connected || linked.length > 0 || unlinked.length > 0);
  // Rises in when it shows up after the note did (first link, a slow load), not when it was
  // there from the start.
  const [entering, setEntering] = useState({ noteId, animate: !visible });
  if (entering.noteId !== noteId) setEntering({ noteId, animate: !visible });
  if (!visible) return null;

  const open = (key: string) => {
    const node: GraphNode | undefined = byKey.get(key);
    if (!node || key === focusKey) return;
    if (node.kind === "note" && node.note_id) openNote(node.note_id, { how: "link" });
    else if (node.kind === "person") navigate({ name: "people", personId: node.key.slice(2) });
    else if (node.kind === "missing") create.mutate({ title: node.label, categoryId });
    else if (node.kind === "tag") openGraph(key);
  };

  const nodeMenu = (key: string) => {
    const node = byKey.get(key);
    if (!node || key === focusKey) return null;
    const removable = node.kind !== "tag" && added.has(linkKey(node.label));
    return (
      <>
        <ContextMenuItem icon={OPEN_ACTION[node.kind].icon} onSelect={() => open(key)}>
          {OPEN_ACTION[node.kind].label}
        </ContextMenuItem>
        {removable && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              icon={Unlink}
              disabled={removeLink.isPending}
              onSelect={() => removeLink.mutate(node.label)}
            >
              Remove link
            </ContextMenuItem>
          </>
        )}
      </>
    );
  };

  return (
    <motion.section
      className="nt-connections"
      aria-label="Connections"
      initial={entering.animate ? { opacity: 0, y: reduced ? 0 : 8 } : false}
      animate={{ opacity: 1, y: 0, transition: reduced ? reducedTransition : springs.gentle }}
    >
      <header className="nt-connections-head">
        <h2 className="nt-connections-title">Connections</h2>
        {connected && (
          <div className="nt-connections-tools">
            <SegmentedControl
              label="How far out"
              options={DEPTHS}
              value={depth}
              onChange={setDepth}
            />
            <IconButton
              icon={Expand}
              label="Open in graph"
              size="sm"
              onClick={() => openGraph(`n:${noteId}`)}
            />
          </div>
        )}
      </header>
      {connected && (
        <Graph
          className="nt-connections-graph"
          variant="inline"
          layoutKey={`local:${noteId}`}
          nodes={view.nodes}
          edges={view.edges}
          focusKey={focusKey}
          onOpen={open}
          nodeMenu={nodeMenu}
          peek={peek}
          label={`This note's connections: ${plural(view.nodes.length - 1, "note, person or tag", "notes, people and tags")}.`}
        />
      )}

      {linked.length > 0 && (
        <div className="nt-mentions">
          <h3 className="nt-mentions-title">
            Linked mentions <span className="nt-mentions-count">{linked.length}</span>
          </h3>
          <ul>
            {linked.map((m) => (
              <MentionRow key={m.note.id} mention={m} />
            ))}
          </ul>
        </div>
      )}
      {unlinked.length > 0 && (
        <div className="nt-mentions">
          <button
            type="button"
            className="nt-mentions-toggle"
            aria-expanded={showUnlinked}
            onClick={() => setShowUnlinked((v) => !v)}
          >
            <Icon icon={ChevronRight} size="sm" className="nt-mentions-chevron" />
            Unlinked mentions <span className="nt-mentions-count">{unlinked.length}</span>
          </button>
          <Collapse open={showUnlinked}>
            <ul>
              {unlinked.map((m) => (
                <MentionRow
                  key={m.note.id}
                  mention={m}
                  action={
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Link2}
                      disabled={link.isPending}
                      onClick={() => link.mutate({ sourceId: m.note.id, targetId: noteId })}
                    >
                      Link
                    </Button>
                  }
                />
              ))}
            </ul>
          </Collapse>
        </div>
      )}
    </motion.section>
  );
}

function MentionRow({ mention, action }: { mention: Mention; action?: React.ReactNode }) {
  return (
    <li className="nt-backlink">
      <button
        type="button"
        className="nt-backlink-open"
        onClick={(event) => openNote(mention.note.id, { how: howFromClick(event, "link") })}
        onAuxClick={(event) => {
          if (event.button === 1) openNote(mention.note.id, { how: "background" });
        }}
      >
        <span className="nt-backlink-title">{displayTitle(mention.note.title)}</span>
        {mention.excerpt && <span className="nt-backlink-excerpt">{mention.excerpt}</span>}
      </button>
      {action}
    </li>
  );
}
