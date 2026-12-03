import { render, screen } from "@testing-library/react";
import type { NoteSummary } from "@/ipc/types";
import { NotePeekBody } from "./NotePeek";

const note = (over: Partial<NoteSummary>): NoteSummary => ({
  id: "n1",
  title: "Will testing",
  aliases: [],
  gist: null,
  gist_by_cilica: false,
  snippet: "You and Will tested the app together, going through its graph view and…",
  category_id: null,
  kind: "manual",
  meeting_app: null,
  position: 0,
  created_at: "2026-11-30T00:00:00Z",
  updated_at: "2026-11-30T00:00:00Z",
  deleted_at: null,
  ...over,
});

const sparkle = () => document.querySelector(".nt-peek-by-cilica");

describe("NotePeekBody", () => {
  it("marks a summary Cilica wrote", () => {
    render(
      <NotePeekBody
        note={note({ gist: "Graph view test with Will; six fixes agreed.", gist_by_cilica: true })}
        category="Notes"
      />,
    );
    expect(sparkle()).not.toBeNull();
    expect(screen.getByText(/Graph view test with Will/).textContent).toBe(
      "Summary by Cilica: Graph view test with Will; six fixes agreed.",
    );
  });

  it("leaves the note's own words unmarked", () => {
    const { unmount } = render(<NotePeekBody note={note({})} category="Notes" />);
    expect(screen.getByText(/You and Will tested/)).toBeTruthy();
    expect(sparkle()).toBeNull();
    unmount();
    render(
      <NotePeekBody
        note={note({ gist: "Hiring plan for Q3", gist_by_cilica: false })}
        category="Notes"
      />,
    );
    expect(sparkle()).toBeNull();
  });
});
