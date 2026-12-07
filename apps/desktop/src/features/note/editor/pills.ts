/**
 * Pills in a note: a moment in the meeting (`[22:48]`) and a due date (`[due 2026-12-08]`).
 * Both are inline tokens (inlineToken.ts), so they round-trip as Markdown and open up into it
 * from the keyboard.
 *
 * - A **moment** links to that point in the transcript. It is quiet grey with a transcript icon;
 *   past the end of the recording, or in a note with none, it is plain and goes nowhere.
 * - A **due date** says "Due tomorrow", "Due Tue 8 Dec" or "Overdue Fri 4 Dec" and opens a menu
 *   to change it. In a ticked action item it reads "Done".
 *
 * The note view says what a moment points at and opens the menus (`PillHandlers`). Ticking a task,
 * or the transcript arriving, redraws the pills through node decorations.
 */
import { Extension, mergeAttributes, Node } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { clock } from "@/lib/format";
import {
  type DueState,
  dueLook,
  dueMarkdown,
  matchDue,
  matchTime,
  timeMarkdown,
} from "@/lib/pills";
import { type DomIcon, iconMarkup } from "@/ui/iconMarkup";
import { inlineToken, takeFresh } from "./inlineToken";

/** Where a moment goes: the transcript, nowhere (after the recording), or no recording at all. */
export type MomentState = "link" | "past" | "none";

/** What the note view needs to open the due date menu over a pill. */
export interface DueRequest {
  pos: number;
  date: string;
  /** The pill, to place the menu under (it shows the menu is open while it is). */
  dom: HTMLElement;
  /** The first moment on the same line: where the date was said. */
  saidAt: number | null;
}

export interface PillHandlers {
  moment: (ms: number) => MomentState;
  openMoment: (ms: number, pos: number) => void;
  /** The pointer rests on a moment (`dom`) or has left it (`null`). */
  hoverMoment: (ms: number, dom: HTMLElement | null) => void;
  openDue: (request: DueRequest) => void;
}

export interface PillOptions {
  handlers: () => PillHandlers | null;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    pills: {
      /** Redraw every pill (the transcript arrived or changed). */
      refreshPills: () => ReturnType;
      /** Set the due date at `pos` to `date` (`YYYY-MM-DD`). */
      setDue: (pos: number, date: string) => ReturnType;
      /** Remove the due date at `pos`, with the space before it. */
      removeDue: (pos: number) => ReturnType;
    };
  }
}

// ───────── Redrawing ─────────

/** What a pill's view needs beyond its own attributes, as a node decoration's spec. */
interface PillDeco {
  /** In a ticked task. */
  done: boolean;
  /** Bumped by `refreshPills`. */
  version: number;
}

const decoKey = new PluginKey<{ version: number; set: DecorationSet }>("pillDecorations");

function isPill(node: PMNode): boolean {
  return node.type.name === "timeRef" || node.type.name === "dueDate";
}

function decorate(doc: PMNode, version: number): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!isPill(node)) return;
    const $pos = doc.resolve(pos);
    let done = false;
    for (let d = $pos.depth; d > 0; d--) {
      const parent = $pos.node(d);
      if (parent.type.name === "taskItem") {
        done = parent.attrs.checked === true;
        break;
      }
    }
    decos.push(Decoration.node(pos, pos + node.nodeSize, {}, { done, version } satisfies PillDeco));
  });
  return DecorationSet.create(doc, decos);
}

function pillDeco(decorations: readonly Decoration[]): PillDeco {
  const spec = decorations.find((d) => "version" in (d.spec as object))?.spec as
    | PillDeco
    | undefined;
  return spec ?? { done: false, version: 0 };
}

/** Node decorations that tell pills when to redraw, plus the commands that change them. */
export const PillSupport = Extension.create({
  name: "pillSupport",

  addCommands() {
    return {
      refreshPills:
        () =>
        ({ tr, dispatch }) => {
          dispatch?.(tr.setMeta(decoKey, "refresh"));
          return true;
        },
      setDue:
        (pos, date) =>
        ({ tr, state, dispatch }) => {
          if (state.doc.nodeAt(pos)?.type.name !== "dueDate") return false;
          dispatch?.(tr.setNodeMarkup(pos, undefined, { date }));
          return true;
        },
      removeDue:
        (pos) =>
        ({ tr, state, dispatch }) => {
          const node = state.doc.nodeAt(pos);
          if (node?.type.name !== "dueDate") return false;
          const space = state.doc.textBetween(pos - 1, pos) === " " ? 1 : 0;
          dispatch?.(tr.delete(pos - space, pos + node.nodeSize));
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: decoKey,
        state: {
          init: (_, state) => ({ version: 0, set: decorate(state.doc, 0) }),
          apply: (tr, value) => {
            const refresh = tr.getMeta(decoKey) === "refresh";
            if (!refresh && !tr.docChanged) return value;
            const version = value.version + (refresh ? 1 : 0);
            return { version, set: decorate(tr.doc, version) };
          },
        },
        props: { decorations: (state) => decoKey.getState(state)?.set },
      }),
    ];
  },
});

// ───────── Views ─────────

/** A pill's element: `nt-pill` with a leading icon slot and a label. */
function pillShell(kind: "time" | "due"): HTMLElement {
  const dom = document.createElement("span");
  dom.className = `nt-pill nt-pill-${kind} nt-anim-host`;
  dom.contentEditable = "false";
  return dom;
}

/** Opens the pill when it is selected and Enter is pressed (the click's keyboard twin). */
function enterOpens(name: string, open: (node: PMNode, pos: number, dom: HTMLElement) => void) {
  return ({ editor }: { editor: import("@tiptap/core").Editor }) => {
    const { selection } = editor.state;
    if (!(selection instanceof NodeSelection) || selection.node.type.name !== name) return false;
    const dom = editor.view.nodeDOM(selection.from);
    if (!(dom instanceof HTMLElement)) return false;
    open(selection.node, selection.from, dom);
    return true;
  };
}

// ───────── Moments ─────────

const timeRefToken = inlineToken<{ ms: number }, PillOptions>({
  name: "timeRef",
  markdown: ({ ms }) => timeMarkdown(ms),
  match: (src) => {
    const m = matchTime(src);
    return m ? { raw: m.raw, attrs: { ms: m.ms } } : null;
  },
  start: (src) => src.search(/\\?\[\d/),
  typed: /\[\d{1,3}:\d{2}(?::\d{2})?\]$/,
  pasted: /\[\d{1,3}:\d{2}(?::\d{2})?\](?![([])/g,
  open: () => 1,
  close: 1,
});

export const TimeRef = Node.create<PillOptions>({
  name: "timeRef",
  ...timeRefToken,

  addOptions() {
    return { handlers: () => null };
  },

  addAttributes() {
    return { ms: { default: 0 } };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-time-ms]",
        getAttrs: (el) => ({ ms: Number((el as HTMLElement).dataset.timeMs) || 0 }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-time-ms": String(node.attrs.ms) }),
      clock(node.attrs.ms as number),
    ];
  },

  addKeyboardShortcuts() {
    const handlers = this.options.handlers;
    return {
      ...timeRefToken.addKeyboardShortcuts?.call(this),
      Enter: enterOpens("timeRef", (node, pos) => {
        const h = handlers();
        if (h?.moment(node.attrs.ms) === "link") h.openMoment(node.attrs.ms, pos);
      }),
    };
  },

  addNodeView() {
    const handlers = this.options.handlers;
    return ({ node: initial, getPos }) => {
      let node: PMNode = initial;
      let state: MomentState | null = null;
      const dom = pillShell("time");
      if (takeFresh(initial)) dom.classList.add("is-new");
      const label = document.createElement("span");
      label.className = "nt-pill-label";

      const render = () => {
        const ms = node.attrs.ms as number;
        const next = handlers()?.moment(ms) ?? "none";
        label.textContent = clock(ms);
        if (next !== state) {
          state = next;
          dom.dataset.state = next;
          dom.innerHTML = next === "link" ? iconMarkup("captions", "nt-i-tip") : "";
          dom.append(label);
          if (next === "link") dom.setAttribute("role", "link");
          else dom.removeAttribute("role");
        }
        dom.setAttribute(
          "aria-label",
          next === "link" ? `Go to ${clock(ms)} in the transcript` : clock(ms),
        );
        dom.title = next === "past" ? "After the recording ends" : "";
      };
      render();

      const open = (event: MouseEvent) => {
        if (event.button !== 0 || state !== "link") return;
        event.preventDefault();
        event.stopPropagation();
        const pos = getPos();
        if (pos !== undefined) handlers()?.openMoment(node.attrs.ms, pos);
      };
      const enter = () => state === "link" && handlers()?.hoverMoment(node.attrs.ms, dom);
      const leave = () => handlers()?.hoverMoment(node.attrs.ms, null);
      dom.addEventListener("click", open);
      dom.addEventListener("pointerenter", enter);
      dom.addEventListener("pointerleave", leave);

      return {
        dom,
        update: (next: PMNode) => {
          if (next.type !== node.type) return false;
          node = next;
          render();
          return true;
        },
        selectNode: () => dom.classList.add("is-selected"),
        deselectNode: () => dom.classList.remove("is-selected"),
        ignoreMutation: () => true,
        destroy: () => {
          leave();
          dom.removeEventListener("click", open);
          dom.removeEventListener("pointerenter", enter);
          dom.removeEventListener("pointerleave", leave);
        },
      };
    };
  },
});

// ───────── Due dates ─────────

/** Each state's icon and its hover motion. */
const DUE_ICON: Record<DueState, [DomIcon, string]> = {
  later: ["calendar", "nt-i-tip"],
  soon: ["clock", "nt-i-clock"],
  overdue: ["circleAlert", "nt-i-bell"],
  done: ["check", ""],
};

/** The first moment in the block holding `pos`, where a due date was said. */
function saidAt(doc: PMNode, pos: number): number | null {
  const $pos = doc.resolve(pos);
  let found: number | null = null;
  $pos.parent.forEach((child) => {
    if (found === null && child.type.name === "timeRef") found = child.attrs.ms as number;
  });
  return found;
}

const dueDateToken = inlineToken<{ date: string }, PillOptions>({
  name: "dueDate",
  markdown: ({ date }) => dueMarkdown(date),
  match: (src) => {
    const m = matchDue(src);
    return m ? { raw: m.raw, attrs: { date: m.date } } : null;
  },
  start: (src) => src.search(/\\?\[due /i),
  typed: /\[due \d{4}-\d{2}-\d{2}\]$/i,
  pasted: /\[due \d{4}-\d{2}-\d{2}\](?![([])/gi,
  open: () => 1,
  close: 1,
});

export const DueDate = Node.create<PillOptions>({
  name: "dueDate",
  ...dueDateToken,

  addOptions() {
    return { handlers: () => null };
  },

  addAttributes() {
    return { date: { default: "" } };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-due]",
        getAttrs: (el) => ({ date: (el as HTMLElement).dataset.due ?? "" }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const look = dueLook(node.attrs.date as string, false);
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-due": node.attrs.date }),
      `${look.prefix} ${look.label}`.trim(),
    ];
  },

  addKeyboardShortcuts() {
    const handlers = this.options.handlers;
    return {
      ...dueDateToken.addKeyboardShortcuts?.call(this),
      Enter: enterOpens("dueDate", (node, pos, dom) =>
        handlers()?.openDue({
          pos,
          date: node.attrs.date,
          dom,
          saidAt: saidAt(this.editor.state.doc, pos),
        }),
      ),
    };
  },

  addNodeView() {
    const handlers = this.options.handlers;
    return ({ node: initial, getPos, decorations, editor }) => {
      let node: PMNode = initial;
      let done = pillDeco(decorations).done;
      let shown: DueState | null = null;
      const dom = pillShell("due");
      if (takeFresh(initial)) dom.classList.add("is-new");
      dom.setAttribute("role", "button");
      dom.setAttribute("aria-haspopup", "menu");
      const icon = document.createElement("span");
      icon.className = "nt-pill-icon";
      const pre = document.createElement("span");
      pre.className = "nt-pill-pre";
      const label = document.createElement("span");
      label.className = "nt-pill-label";
      dom.append(icon, pre, label);
      dom.insertAdjacentHTML("beforeend", iconMarkup("chevronDown", "nt-pill-chev"));

      const render = () => {
        const look = dueLook(node.attrs.date as string, done);
        if (look.state !== shown) {
          // From a date to Done the tick draws itself; loading a ticked task shows it drawn.
          dom.classList.toggle("is-ticked", shown !== null && look.state === "done");
          shown = look.state;
          dom.dataset.state = look.state;
          const [glyph, motion] = DUE_ICON[look.state];
          icon.innerHTML = iconMarkup(glyph, motion);
        }
        pre.textContent = look.prefix;
        pre.hidden = !look.prefix;
        label.textContent = look.label;
        dom.setAttribute(
          "aria-label",
          `${look.prefix} ${look.label}`.trim().concat(". Change due date"),
        );
      };
      render();

      const open = (event: MouseEvent) => {
        if (event.button !== 0 || !editor.isEditable) return;
        event.preventDefault();
        event.stopPropagation();
        const pos = getPos();
        if (pos === undefined) return;
        handlers()?.openDue({
          pos,
          date: node.attrs.date,
          dom,
          saidAt: saidAt(editor.state.doc, pos),
        });
      };
      dom.addEventListener("click", open);

      return {
        dom,
        update: (next: PMNode, nextDecorations) => {
          if (next.type !== node.type) return false;
          node = next;
          done = pillDeco(nextDecorations).done;
          render();
          return true;
        },
        selectNode: () => dom.classList.add("is-selected"),
        deselectNode: () => dom.classList.remove("is-selected"),
        ignoreMutation: () => true,
        destroy: () => dom.removeEventListener("click", open),
      };
    };
  },
});
