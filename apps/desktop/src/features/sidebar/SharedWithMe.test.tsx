import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/app/queryKeys";
import { api } from "@/ipc/client";
import type { SharedNote } from "@/ipc/types";
import { TooltipProvider } from "@/ui";
import { SharedWithMe } from "./SharedWithMe";

afterEach(() => vi.restoreAllMocks());

const CODE = Array.from({ length: 12 }, (_, i) => String(20000 + i)).join(" ");

/** A note from Lena that hasn't opened because her keys changed, and one still waiting for a key. */
const NOTES: SharedNote[] = [
  {
    note_id: null,
    space_id: "space_roadmap",
    title: "",
    owner_name: "Lena Fischer",
    role: "viewer",
    waiting_for_key: true,
    owner_keys_changed: { user_id: "u_lena", name: "Lena Fischer", safety_code: CODE },
    shared_at: "2026-12-05T10:00:00Z",
  },
  {
    note_id: null,
    space_id: "space_offsite",
    title: "",
    owner_name: "Marco Diaz",
    role: "editor",
    waiting_for_key: true,
    owner_keys_changed: null,
    shared_at: "2026-12-05T09:00:00Z",
  },
];

/** Shared with me with `NOTES`, and confirming keys spied on. */
function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.sharedWithMe, NOTES);
  const confirm = vi.spyOn(api, "sharingTrustOwnerKeys").mockResolvedValue(null);
  render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <SharedWithMe />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { confirm, user: userEvent.setup() };
}

describe("Shared with me", () => {
  it("shows an owner's new safety code and confirms only on the person's click, with that code", async () => {
    const { confirm, user } = setup();
    await user.click(
      screen.getByRole("button", { name: /^From Lena Fischer\. Lena's keys changed/ }),
    );

    const panel = await screen.findByRole("dialog", { name: "Confirm Lena Fischer's new keys" });
    expect(panel).toHaveTextContent("20000");
    expect(panel).toHaveTextContent("20011");
    expect(panel).toHaveTextContent("If they match, it's really Lena.");
    expect(confirm).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "The codes match: confirm new keys" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("space_roadmap", "u_lena", CODE));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("leaves a note waiting for its key as it is, with nothing to confirm", () => {
    setup();
    expect(screen.queryByRole("button", { name: /^From Marco Diaz/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^From Marco Diaz\. Waiting for Marco's computer/)).toBeVisible();
  });
});
