/**
 * Cilica's own services from the signed-in server, for Settings and setup: where each stands,
 * and choosing them. Choosing is always the person's own step; the backend remembers what was
 * in use before and switches back on sign-out.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { qk } from "@/app/queryKeys";
import { useAccountStatus } from "@/features/account/hooks";
import { useEncryptionStatus } from "@/features/account/useEncryption";
import { useSettings } from "@/features/settings/hooks";
import { api, errorMessage } from "@/ipc/client";
import { toast } from "@/lib/toast";
import { offersFor, type ServerServices, serverServices } from "./offers";

/** Where Cilica's own models and Cilica Cloud transcription stand for this person. */
export function useServerServices(): ServerServices {
  const { data: account } = useAccountStatus();
  const { data: encryption } = useEncryptionStatus();
  return serverServices(account, encryption);
}

/** The services on the plan that aren't in use yet, to offer after signing in. */
export function useServiceOffers() {
  const services = useServerServices();
  const { data: settings } = useSettings();
  return { services, offers: offersFor(services, settings) };
}

/** Switches the assistant to Cilica's own models (with `model`, or the server's first choice). */
export function useChooseCilicaAssistant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (model: string | null) => api.chooseCilicaAssistant(model),
    onSuccess: (settings) => {
      queryClient.setQueryData(qk.settings, settings);
      void queryClient.invalidateQueries({ queryKey: qk.providerStatus });
    },
    onError: (error) =>
      toast.error("Cilica's own models weren't turned on", { description: errorMessage(error) }),
  });
}

/** Switches transcription to Cilica Cloud. Call only after the person confirmed sending audio. */
export function useChooseCilicaTranscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.chooseCilicaTranscription(),
    onSuccess: (settings) => queryClient.setQueryData(qk.settings, settings),
    onError: (error) =>
      toast.error("Cilica Cloud wasn't turned on", { description: errorMessage(error) }),
  });
}
