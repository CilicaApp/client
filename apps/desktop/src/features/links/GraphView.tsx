/**
 * The graph (⌘G): every note and what it links to. Find is in the band; the few options sit
 * behind one button and start hidden. Click a note to open it, a note not created yet to create
 * it, a person to see Saved people. Drag to move, pinch or ⌘-scroll to zoom. Play replays the
 * graph growing, note by note, in the order they were created. Notes in a category that has a
 * colour take that colour; right-click a note (or a category in the key) to change it, as in the
 * sidebar.
 */
import { Maximize, Minus, Play, Plus, Search, SlidersHorizontal, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate, openNote } from "@/app/router";
import {
  CategoryColorPicker,
  type ScreenPoint,
  useCustomColor,
} from "@/features/notes/CategoryColorPicker";
import {
  categoryColorCss,
  categorySwatchValue,
  customColorsInUse,
  swatchPick,
} from "@/features/notes/categoryColor";
import { useCategories, useCreateNamedNote, useSetCategoryColor } from "@/features/notes/hooks";
import { useNotePeek } from "@/features/notes/NotePeek";
import { CanvasBand } from "@/features/shell/CanvasBand";
import type { Category, GraphNode } from "@/ipc/types";
import { plural } from "@/lib/format";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSwatches,
  Crumb,
  EmptyState,
  Field,
  Graph,
  type GraphHandle,
  IconButton,
  Menu,
  MenuContent,
  MenuSwatches,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  ViewLayer,
} from "@/ui";
import { growthOrder, OPEN_ACTION, searchNodes, toView } from "./graphModel";
import { useLinkGraph } from "./hooks";
import { useGraphOptions } from "./store";

/** Stable while categories load, so the view is not rebuilt on every render. */
const NO_CATEGORIES: Category[] = [];

export function GraphView({ focus }: { focus?: string }) {
  const { data: graph, isLoading } = useLinkGraph(null, 1);
  const { data: categories = NO_CATEGORIES } = useCategories();
  const options = useGraphOptions();
  const [query, setQuery] = useState("");
  const graphRef = useRef<GraphHandle>(null);
  const create = useCreateNamedNote();
  /** During a replay, the step on screen (-1 before the first); null when not replaying. */
  const [growStep, setGrowStep] = useState<number | null>(null);

  const view = useMemo(
    () => (graph ? toView(graph, options, categories, focus ?? null) : { nodes: [], edges: [] }),
    [graph, options, categories, focus],
  );
  const growth = useMemo(() => (graph ? growthOrder(graph, view) : null), [graph, view]);
  const growing = growStep !== null;
  const toggleGrow = () => {
    if (growing) {
      graphRef.current?.stopGrowing();
      return;
    }
    if (!growth) return;
    setGrowStep(-1);
    graphRef.current?.grow(growth.ranks);
  };
  const growDate = growStep !== null && growStep >= 0 ? growth?.when[growStep] : undefined;
  const matches = useMemo(() => searchNodes(view.nodes, query), [view.nodes, query]);
  const byKey = useMemo(
    () => new Map((graph?.nodes ?? []).map((n) => [n.key, n] as const)),
    [graph],
  );

  // Opened on a note or tag: bring it to the middle once the layout has had a moment.
  useEffect(() => {
    if (!focus || !view.nodes.some((n) => n.key === focus)) return;
    const t = setTimeout(() => graphRef.current?.centerOn(focus), 700);
    return () => clearTimeout(t);
  }, [focus, view.nodes]);

  const open = (key: string) => {
    const node: GraphNode | undefined = byKey.get(key);
    if (!node) return;
    switch (node.kind) {
      case "note":
        if (node.note_id) openNote(node.note_id);
        return;
      case "person":
        navigate({ name: "people", personId: node.key.slice(2) });
        return;
      case "missing":
        create.mutate({ title: node.label, categoryId: null });
        return;
      case "tag":
        setQuery(node.label);
        graphRef.current?.centerOn(key);
    }
  };

  // A node's menu can open the custom colour picker; it opens where the menu was.
  const nodeCustom = useCustomColor();
  const [menuAt, setMenuAt] = useState<ScreenPoint | null>(null);
  const [menuCategory, setMenuCategory] = useState<Category | null>(null);

  const nodeMenu = (key: string) => {
    const node = byKey.get(key);
    if (!node) return null;
    const category =
      node.kind === "note" ? categories.find((c) => c.id === node.category_id) : undefined;
    // A tag here narrows Find rather than opening another graph.
    const action =
      node.kind === "tag" ? { label: "Find in graph", icon: Search } : OPEN_ACTION[node.kind];
    return (
      <>
        <ContextMenuItem icon={action.icon} onSelect={() => open(key)}>
          {action.label}
        </ContextMenuItem>
        {category && (
          <>
            <ContextMenuSeparator />
            <CategoryColor
              category={category}
              swatches={ContextMenuSwatches}
              onCustom={() => {
                setMenuCategory(category);
                nodeCustom.onCustom();
              }}
            />
          </>
        )}
      </>
    );
  };

  // Resting on a note shows its preview, as on a tab. Not during a replay: the graph is moving.
  const notePeek = useNotePeek();
  const peek = (key: string) => {
    const node = byKey.get(key);
    return node?.kind === "note" && node.note_id && !growing ? notePeek(node.note_id) : null;
  };

  const legendCounts = useMemo(() => {
    const c: Record<string, number> = { link: 0, dotted: 0 };
    for (const n of graph?.nodes ?? []) {
      c[n.kind] = (c[n.kind] ?? 0) + 1;
      if (n.kind === "note" && n.category_id)
        c[`cat:${n.category_id}`] = (c[`cat:${n.category_id}`] ?? 0) + 1;
    }
    for (const e of graph?.edges ?? []) {
      if (e.kind === "transcript") c.dotted = (c.dotted ?? 0) + 1;
      else c.link = (c.link ?? 0) + 1;
    }
    return c;
  }, [graph]);
  const noteCount = graph?.nodes.filter((n) => n.kind === "note").length ?? 0;
  const linkCount = graph?.edges.filter((e) => e.kind !== "transcript").length ?? 0;

  return (
    <ViewLayer>
      <CanvasBand
        start={<Crumb parts={["Graph"]} />}
        center={
          <Field
            className="nt-graph-find"
            size="sm"
            icon={Search}
            type="search"
            placeholder="Find in graph"
            aria-label="Find in graph"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
              if (e.key === "Enter" && matches?.size) {
                const first = view.nodes.find((n) => matches.has(n.key));
                if (first) graphRef.current?.centerOn(first.key);
              }
            }}
            trailing={
              matches ? (
                <span className="nt-graph-find-count" aria-live="polite">
                  {matches.size === 0 ? "No match" : plural(matches.size, "match", "matches")}
                </span>
              ) : undefined
            }
          />
        }
        end={
          <>
            <IconButton
              icon={growing ? Square : Play}
              label={growing ? "Stop replay" : "Replay how your notes grew"}
              pressed={growing}
              disabled={noteCount === 0}
              onClick={toggleGrow}
            />
            <Popover>
              <PopoverTrigger asChild>
                <IconButton icon={SlidersHorizontal} label="Graph options" />
              </PopoverTrigger>
              <PopoverContent align="end" label="Graph options" className="nt-graph-options">
                <div className="nt-menu-heading">Show</div>
                <OptionRow
                  label="People"
                  checked={options.people}
                  onChange={(people) => options.set({ people })}
                />
                <OptionRow
                  label="Tags"
                  checked={options.tags}
                  onChange={(tags) => options.set({ tags })}
                />
                <OptionRow
                  label="Notes not created yet"
                  checked={options.missing}
                  onChange={(missing) => options.set({ missing })}
                />
              </PopoverContent>
            </Popover>
          </>
        }
      />
      <div
        className="nt-graph-stage"
        onContextMenuCapture={(e) => setMenuAt({ x: e.clientX, y: e.clientY })}
      >
        {!isLoading && noteCount === 0 ? (
          <EmptyState art="search" title="Nothing to show yet">
            Your notes and the links between them appear here. Type [[ in a note to link it to
            another.
          </EmptyState>
        ) : (
          <>
            {menuCategory && (
              <CategoryColorPicker
                category={categories.find((c) => c.id === menuCategory.id) ?? menuCategory}
                open={nodeCustom.open}
                onOpenChange={nodeCustom.setOpen}
                at={menuAt}
              />
            )}
            <Graph
              ref={graphRef}
              layoutKey="global"
              nodes={view.nodes}
              edges={view.edges}
              focusKey={focus ?? null}
              highlight={matches}
              onOpen={open}
              nodeMenu={nodeMenu}
              onNodeMenuCloseAutoFocus={nodeCustom.onCloseAutoFocus}
              peek={peek}
              onGrowStep={setGrowStep}
              label={`Graph of ${plural(noteCount, "note", "notes")} and ${plural(linkCount, "link", "links")}. Use Find in graph to look for a note.`}
            />
            {growing
              ? growDate && <p className="nt-graph-hint nt-graph-when">{createdOn(growDate)}</p>
              : linkCount === 0 &&
                !isLoading && (
                  <p className="nt-graph-hint">
                    No links yet. Type [[ in a note to link it to another.
                  </p>
                )}
            <Legend counts={legendCounts} categories={categories} filter={options} />
            <div className="nt-graph-zoom" role="toolbar" aria-label="Zoom">
              <IconButton
                icon={Minus}
                label="Zoom out"
                size="sm"
                onClick={() => graphRef.current?.zoomBy(1 / 1.4)}
              />
              <IconButton
                icon={Maximize}
                label="Fit to window"
                size="sm"
                disabled={growing}
                onClick={() => graphRef.current?.fit()}
              />
              <IconButton
                icon={Plus}
                label="Zoom in"
                size="sm"
                onClick={() => graphRef.current?.zoomBy(1.4)}
              />
            </div>
          </>
        )}
      </div>
    </ViewLayer>
  );
}

/** "Created 3 March 2026", for the date shown while the graph replays. */
function createdOn(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `Created ${date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}`;
}

function OptionRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the switch is a button inside the label
    <label className="nt-graph-option">
      <span>{label}</span>
      <Switch checked={checked} onCheckedChange={onChange} label={label} />
    </label>
  );
}

/**
 * What the dots and lines mean, plain in the corner. Each coloured category with notes in the
 * graph gets its own row (click it to change the colour); every other note is "Notes" (or
 * "Other notes" beside them).
 */
function Legend({
  categories,
  filter,
  counts,
}: {
  /** How many of each item: node kinds, `cat:<id>`, `link`, `dotted`. */
  counts: Record<string, number>;
  /** In sidebar order; only those with a colour are listed. */
  categories: readonly Category[];
  filter: { people: boolean; tags: boolean; missing: boolean };
}) {
  const items: {
    key: string;
    label: string;
    swatch: string;
    count?: number;
    category?: Category;
  }[] = [];
  let colouredNotes = 0;
  for (const c of categories) {
    const count = counts[`cat:${c.id}`] ?? 0;
    if (!count || !categoryColorCss(c)) continue;
    colouredNotes += count;
    items.push({ key: c.id, label: c.name, swatch: "group", count, category: c });
  }
  items.push({
    key: "note",
    label: items.length ? "Other notes" : "Notes",
    swatch: "note",
    count: (counts.note ?? 0) - colouredNotes,
  });
  if (filter.people)
    items.push({ key: "person", label: "People", swatch: "person", count: counts.person });
  if (filter.tags) items.push({ key: "tag", label: "Tags", swatch: "tag", count: counts.tag });
  if (filter.missing)
    items.push({
      key: "missing",
      label: "Not created yet",
      swatch: "missing",
      count: counts.missing,
    });
  // Each key's mark pops in after the one before it (`--i` on the row, `nt-dot-pop` on the mark).
  const order = (i: number) => ({ "--i": i }) as React.CSSProperties;
  return (
    <ul className="nt-graph-legend" aria-label="Key">
      {items.map(({ key, label, swatch, count, category }, i) =>
        category ? (
          <CategoryKey key={key} category={category} count={count} index={i} />
        ) : (
          <li key={key} style={order(i)}>
            <span className="nt-graph-swatch nt-dot-pop" data-swatch={swatch} aria-hidden />
            {label}
            <Count n={count} />
          </li>
        ),
      )}
      <li style={order(items.length)}>
        <span className="nt-graph-swatch nt-dot-pop" data-swatch="line" aria-hidden />
        Link
        <Count n={counts.link} />
      </li>
      {filter.people && (
        <li style={order(items.length + 1)}>
          <span className="nt-graph-swatch nt-dot-pop" data-swatch="dotted" aria-hidden />
          Heard in a meeting
          <Count n={counts.dotted} />
        </li>
      )}
    </ul>
  );
}

/** A coloured category in the key: click or right-click it to change the colour. */
function CategoryKey({
  category,
  count,
  index,
}: {
  category: Category;
  count?: number;
  index: number;
}) {
  const [open, setOpen] = useState(false);
  const custom = useCustomColor();
  return (
    <li style={{ "--i": index } as React.CSSProperties}>
      <Menu open={open} onOpenChange={setOpen}>
        <CategoryColorPicker category={category} open={custom.open} onOpenChange={custom.setOpen}>
          <MenuTrigger asChild>
            <button
              type="button"
              className="nt-graph-legend-pick"
              aria-label={`${category.name}: change colour`}
              onContextMenu={(e) => {
                e.preventDefault();
                setOpen(true);
              }}
            >
              <span
                className="nt-graph-swatch nt-dot-pop"
                data-swatch="group"
                style={
                  { "--swatch": categoryColorCss(category) ?? undefined } as React.CSSProperties
                }
                aria-hidden
              />
              {category.name}
              <Count n={count} />
            </button>
          </MenuTrigger>
        </CategoryColorPicker>
        <MenuContent side="top" align="start" onCloseAutoFocus={custom.onCloseAutoFocus}>
          <CategoryColor category={category} swatches={MenuSwatches} onCustom={custom.onCustom} />
        </MenuContent>
      </Menu>
    </li>
  );
}

/** The colour row for a category, as in its sidebar menu, in a context menu or a dropdown. */
function CategoryColor({
  category,
  swatches: Swatches,
  onCustom,
}: {
  category: Category;
  swatches: typeof ContextMenuSwatches;
  onCustom?: () => void;
}) {
  const setColor = useSetCategoryColor();
  const { data: categories = NO_CATEGORIES } = useCategories();
  return (
    <Swatches
      label={`${category.name} colour`}
      value={categorySwatchValue(category)}
      customs={customColorsInUse(categories, category.id)}
      onChange={(value) => setColor.mutate({ categoryId: category.id, color: swatchPick(value) })}
      onCustom={onCustom}
    />
  );
}

function Count({ n }: { n: number | undefined }) {
  if (n === undefined) return null;
  return <span className="nt-graph-legend-count">({n.toLocaleString()})</span>;
}
