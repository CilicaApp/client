import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { noteExtensions } from "./extensions";
import { normalizeMarkdown } from "./markdown";
import type { PillHandlers } from "./pills";

let editor: Editor | null = null;
afterEach(() => editor?.destroy());

function open(markdown: string, handlers: Partial<PillHandlers> = {}): Editor {
  const all: PillHandlers = {
    moment: () => "link",
    openMoment: () => undefined,
    hoverMoment: () => undefined,
    openDue: () => undefined,
    ...handlers,
  };
  editor = new Editor({
    extensions: noteExtensions({ pills: () => all }),
    content: markdown,
    contentType: "markdown",
  });
  return editor;
}

/** Where the first node called `name` sits. */
function posOf(e: Editor, name: string): number {
  let at = -1;
  e.state.doc.descendants((node, pos) => {
    if (at < 0 && node.type.name === name) at = pos;
  });
  return at;
}

const pill = (e: Editor, kind: "time" | "due") =>
  e.view.dom.querySelector<HTMLElement>(`.nt-pill-${kind}`);

describe("due dates", () => {
  it("change and go away from the menu's commands", () => {
    const e = open("- [ ] Maya: send the deck [due 2026-12-08] [31:15]");
    e.commands.setDue(posOf(e, "dueDate"), "2026-12-14");
    expect(normalizeMarkdown(e.getMarkdown())).toBe(
      "- [ ] Maya: send the deck [due 2026-12-14] [31:15]",
    );
    e.commands.removeDue(posOf(e, "dueDate"));
    expect(normalizeMarkdown(e.getMarkdown())).toBe("- [ ] Maya: send the deck [31:15]");
  });

  it("reads Done in a ticked task, and comes back when it is unticked", () => {
    const e = open("- [ ] Maya: send the deck [due 2026-12-08]");
    expect(pill(e, "due")?.dataset.state).not.toBe("done");
    const item = posOf(e, "taskItem");
    e.view.dispatch(e.state.tr.setNodeAttribute(item, "checked", true));
    expect(pill(e, "due")?.dataset.state).toBe("done");
    expect(pill(e, "due")?.textContent).toBe("Done");
    e.view.dispatch(e.state.tr.setNodeAttribute(item, "checked", false));
    expect(pill(e, "due")?.dataset.state).not.toBe("done");
  });

  it("opens the menu with where the date was said", () => {
    let said: number | null = null;
    const e = open("- [ ] Maya: send the deck [due 2026-12-08] [31:15]", {
      openDue: (request) => {
        said = request.saidAt;
      },
    });
    pill(e, "due")?.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    expect(said).toBe(1_875_000);
  });
});

describe("moments", () => {
  it("link only where the recording reaches, and redraw when asked", () => {
    let length = 0;
    const e = open("Agreed [22:48]", { moment: (ms) => (ms <= length ? "link" : "none") });
    expect(pill(e, "time")?.dataset.state).toBe("none");
    length = 3_600_000;
    e.commands.refreshPills();
    expect(pill(e, "time")?.dataset.state).toBe("link");
    expect(pill(e, "time")?.getAttribute("role")).toBe("link");
  });

  it("open the transcript on click", () => {
    let opened: number | null = null;
    const e = open("Agreed [22:48]", {
      openMoment: (ms) => {
        opened = ms;
      },
    });
    pill(e, "time")?.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    expect(opened).toBe(1_368_000);
  });
});
