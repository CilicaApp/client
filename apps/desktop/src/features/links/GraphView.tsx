/**
 * The graph (⌘G): every note and what it links to. Find is in the band; the few options sit
 * behind one button and start hidden. Click a note to open it, a note not created yet to create
 * it, a person to see Saved people. Drag to move, pinch or ⌘-scroll to zoom. Play replays the
 * graph growing, note by note, in the order they were created.
 */
import { Maximize, Minus, Play, Plus, Search, SlidersHorizontal, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate, openNote } from "@/app/router";
import { useCategories, useCreateNamedNote } from "@/features/notes/hooks";
import { CanvasBand } from "@/features/shell/CanvasBand";
import type { GraphNode } from "@/ipc/types";
import { plural } from "@/lib/format";
import {
  Crumb,
  EmptyState,
  Field,
  Graph,
  type GraphHandle,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Switch,
  ViewLayer,
} from "@/ui";
import { categoryColor, growthOrder, searchNodes, toView } from "./graphModel";
import { useLinkGraph } from "./hooks";
import { useGraphOptions } from "./store";

const COLOR_BY = [
  { value: "type", label: "Type" },
  { value: "category", label: "Category" },
] as const;

export function GraphView({ focus }: { focus?: string }) {
  const { data: graph, isLoading } = useLinkGraph(null, 1);
  const { data: categories = [] } = useCategories();
  const options = useGraphOptions();
  const [query, setQuery] = useState("");
  const graphRef = useRef<GraphHandle>(null);
  const create = useCreateNamedNote();
  /** During a replay, the step on screen (-1 before the first); null when not replaying. */
  const [growStep, setGrowStep] = useState<number | null>(null);

  // The graph only reads category order (for colour), so collapsing or renaming one in the
  // sidebar must not rebuild the nodes and reheat the layout.
  const categoryOrder = categories.map((c) => c.id).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on categoryOrder on purpose.
  const graphCategories = useMemo(() => categories, [categoryOrder]);
  const view = useMemo(
    () =>
      graph ? toView(graph, options, graphCategories, focus ?? null) : { nodes: [], edges: [] },
    [graph, options, graphCategories, focus],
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

  const legendCounts = useMemo(() => {
    const c: Record<string, number> = { link: 0, dotted: 0 };
    for (const n of graph?.nodes ?? []) {
      c[n.kind] = (c[n.kind] ?? 0) + 1;
      if (n.kind === "note") {
        const cat = n.category_id ?? "none";
        c[`cat:${cat}`] = (c[`cat:${cat}`] ?? 0) + 1;
      }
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
                <div className="nt-menu-heading">Colour by</div>
                <SegmentedControl
                  label="Colour by"
                  options={COLOR_BY}
                  value={options.colorBy}
                  onChange={(colorBy) => options.set({ colorBy })}
                  className="nt-graph-options-seg"
                />
              </PopoverContent>
            </Popover>
          </>
        }
      />
      <div className="nt-graph-stage">
        {!isLoading && noteCount === 0 ? (
          <EmptyState art="search" title="Nothing to show yet">
            Your notes and the links between them appear here. Type [[ in a note to link it to
            another.
          </EmptyState>
        ) : (
          <>
            <Graph
              ref={graphRef}
              layoutKey="global"
              nodes={view.nodes}
              edges={view.edges}
              focusKey={focus ?? null}
              highlight={matches}
              onOpen={open}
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
            <Legend
              counts={legendCounts}
              colorBy={options.colorBy}
              categories={categories}
              filter={options}
            />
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

/** What the dots and lines mean, plain in the corner. */
export function Legend({
  colorBy,
  categories,
  filter,
  counts,
}: {
  /** How many of each item: node kinds, `cat:<id>` / `cat:none`, `link`, `dotted`. */
  counts?: Record<string, number>;
  colorBy: "type" | "category";
  categories: readonly { id: string; name: string }[];
  filter: { people: boolean; tags: boolean; missing: boolean };
}) {
  const items: {
    key: string;
    label: string;
    swatch: string;
    count: string;
    color?: number | null;
  }[] = [];
  if (colorBy === "category" && categories.length) {
    for (const c of categories.slice(0, 7)) {
      items.push({
        key: c.id,
        label: c.name,
        swatch: "group",
        count: `cat:${c.id}`,
        color: categoryColor(categories as never, c.id),
      });
    }
    items.push({ key: "none", label: "No category", swatch: "note", count: "cat:none" });
  } else {
    items.push({ key: "note", label: "Notes", swatch: "note", count: "note" });
  }
  if (filter.people)
    items.push({ key: "person", label: "People", swatch: "person", count: "person" });
  if (filter.tags) items.push({ key: "tag", label: "Tags", swatch: "tag", count: "tag" });
  if (filter.missing)
    items.push({ key: "missing", label: "Not created yet", swatch: "missing", count: "missing" });
  return (
    <ul className="nt-graph-legend" aria-label="Key">
      {items.map((item) => (
        <li key={item.key}>
          <span
            className="nt-graph-swatch"
            data-swatch={item.swatch}
            style={
              item.color
                ? ({ "--swatch": `var(--speaker-${item.color})` } as React.CSSProperties)
                : undefined
            }
            aria-hidden
          />
          {item.label}
          <Count n={counts?.[item.count]} />
        </li>
      ))}
      <li>
        <span className="nt-graph-swatch" data-swatch="line" aria-hidden />
        Link
        <Count n={counts?.link} />
      </li>
      {filter.people && (
        <li>
          <span className="nt-graph-swatch" data-swatch="dotted" aria-hidden />
          Heard in a meeting
          <Count n={counts?.dotted} />
        </li>
      )}
    </ul>
  );
}

function Count({ n }: { n: number | undefined }) {
  if (n === undefined) return null;
  return <span className="nt-graph-legend-count">({n.toLocaleString()})</span>;
}
