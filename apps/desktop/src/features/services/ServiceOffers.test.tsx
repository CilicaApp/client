import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/app/queryKeys";
import { api } from "@/ipc/client";
import { defaultSettings } from "@/ipc/local/settings";
import { READY, signedIn } from "./fixtures";
import { SettingsServiceOffers } from "./ServiceOffers";

afterEach(() => vi.restoreAllMocks());

/** The offers for an account whose plan includes both services, with the switch spied on. */
function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.account, signedIn(["ai", "transcription"]));
  queryClient.setQueryData(qk.encryption, READY);
  queryClient.setQueryData(qk.settings, defaultSettings(true));
  const choose = vi
    .spyOn(api, "chooseCilicaTranscription")
    .mockResolvedValue(defaultSettings(true));
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsServiceOffers />
    </QueryClientProvider>,
  );
  return { choose, user: userEvent.setup() };
}

describe("offering Cilica Cloud", () => {
  it("asks before any audio goes, naming the provider, and switches only on confirm", async () => {
    const { choose, user } = setup();
    await user.click(screen.getByRole("button", { name: "Use Cilica Cloud" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Send meeting audio to Soniox through Cilica Cloud?");
    expect(choose).not.toHaveBeenCalled();

    // The dialog's own confirm, not the offer's button behind it
    const confirm = screen
      .getAllByRole("button", { name: "Use Cilica Cloud" })
      .find((button) => dialog.contains(button));
    if (!confirm) throw new Error("no confirm button in the dialog");
    await user.click(confirm);
    await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps it on this computer when cancelled", async () => {
    const { choose, user } = setup();
    await user.click(screen.getByRole("button", { name: "Use Cilica Cloud" }));
    await user.click(await screen.findByRole("button", { name: "Keep it on this computer" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Use Cilica Cloud" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(choose).not.toHaveBeenCalled();
  });
});
