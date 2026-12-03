/**
 * Cilica at work in the open note: while a turn edits this note, the section it is changing is
 * washed and labelled "Cilica is editing". A suggested edit stays marked, "Waiting for your
 * answer", until you accept or reject it. Only that one section is marked: reading marks nothing,
 * and the marker never travels through the note. The edit comes into view unless you are typing.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/react";
import { useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type Focus, useCilicaActivity } from "@/features/assistant/activity";
import { useProposalStatus } from "@/features/proposals/hooks";
import { CilicaMarker, type MarkerBox } from "@/ui";
import { rangesOf } from "./aiGlow";

type Span = [first: number, last: number];

/** Top-level blocks grouped into sections: each heading starts one. Empty paragraphs are skipped. */
export function sectionsOf(doc: PmNode): Span[] {
  const spans: Span[] = [];
  doc.forEach((node, _offset, index) => {
    if (node.type.name === "paragraph" && node.textContent.trim() === "") return;
    const current = spans[spans.length - 1];
    if (!current || node.type.name === "heading") spans.push([index, index]);
    else current[1] = index;
  });
  return spans;
}

/**
 * The section an edit lands in: the one holding the first of `phrases` found in the note, or the
 * last section when none is found (the edit adds to the end).
 */
export function sectionOf(doc: PmNode, phrases: readonly string[]): Span | null {
  const sections = sectionsOf(doc);
  if (sections.length === 0) return null;
  const first = rangesOf(doc, phrases)
    .map((r) => doc.resolve(r.from).index(0))
    .sort((a, b) => a - b)[0];
  if (first === undefined) return sections[sections.length - 1] ?? null;
  return sections.find(([from, to]) => first >= from && first <= to) ?? [first, first];
}

function blockDom(editor: Editor, index: number): HTMLElement | null {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += editor.state.doc.child(i).nodeSize;
  const dom = editor.view.nodeDOM(pos);
  return dom instanceof HTMLElement ? dom : null;
}

const PAD_X = 10;
const PAD_Y = 6;

function boxOf(editor: Editor, host: HTMLElement, span: Span): MarkerBox | null {
  const first = blockDom(editor, span[0]);
  const last = blockDom(editor, span[1]);
  if (!first || !last) return null;
  const origin = host.getBoundingClientRect();
  const a = first.getBoundingClientRect();
  const b = last.getBoundingClientRect();
  const left = Math.min(a.left, b.left) - origin.left - PAD_X;
  const right = Math.max(a.right, b.right) - origin.left + PAD_X;
  return {
    top: a.top - origin.top - PAD_Y,
    left,
    width: right - left,
    height: b.bottom - a.top + PAD_Y * 2,
  };
}

const LABELS: Record<Focus["mode"], string> = {
  editing: "Cilica is editing",
  suggesting: "Waiting for your answer",
};

export function CilicaAtWork({
  editor,
  noteId,
  children,
}: {
  editor: Editor | null;
  noteId: string;
  children: ReactNode;
}) {
  const current = useCilicaActivity((s) => (s.focus?.noteId === noteId ? s.focus : null));
  // A suggested edit is marked until you answer it; then the marker leaves.
  const status = useProposalStatus(current?.proposalId);
  const focus = current?.proposalId && status && status !== "pending" ? null : current;
  const reduced = useReducedMotion() ?? false;
  const host = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<MarkerBox | null>(null);
  const [place, setPlace] = useState("");
  const [layoutTick, setLayoutTick] = useState(0);
  /** The section last brought into view, so a re-measure does not scroll again. */
  const shown = useRef<string | null>(null);

  // Re-measure when the note's text or the column's width changes.
  useEffect(() => {
    if (!editor || !focus) return;
    const bump = () => setLayoutTick((t) => t + 1);
    editor.on("update", bump);
    const observer = new ResizeObserver(bump);
    observer.observe(editor.view.dom);
    return () => {
      editor.off("update", bump);
      observer.disconnect();
    };
  }, [editor, focus]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutTick asks for a fresh measure
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed || !focus || !host.current) {
      setBox(null);
      shown.current = null;
      return;
    }
    const span = sectionOf(editor.state.doc, focus.phrases);
    setBox(span ? boxOf(editor, host.current, span) : null);
    // An edit you are not typing next to comes into view, once.
    const key = span ? `${focus.turnId}:${span[0]}` : null;
    if (key) setPlace(key);
    if (span && key !== shown.current && !editor.isFocused) {
      blockDom(editor, span[0])?.scrollIntoView({
        block: "nearest",
        behavior: reduced ? "auto" : "smooth",
      });
    }
    shown.current = key;
  }, [editor, focus, layoutTick, reduced]);

  return (
    <div className="nt-editor-host" ref={host}>
      <CilicaMarker box={box} place={place} label={focus ? LABELS[focus.mode] : ""} />
      {children}
    </div>
  );
}
