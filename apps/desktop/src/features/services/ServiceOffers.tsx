/**
 * After signing in, the plan's services as explicit choices (server plan §4): "Use Cilica Cloud
 * for transcription", showing that transcribing on this computer stays available, and "Use
 * Cilica's own models". Nothing switches until the person picks it, and Cilica Cloud first asks
 * before any audio goes to the provider behind it. Shown in setup and in Settings › Account and
 * sync; hidden when the plan offers neither.
 */
import { AudioLines, Bot, Check } from "lucide-react";
import { useState } from "react";
import { useSettings } from "@/features/settings/hooks";
import { usesCilica } from "@/lib/aiModels";
import { Button, Chip, ConfirmDialog, Icon, SettingsRow, SetupCard, SetupList } from "@/ui";
import { useChooseCilicaAssistant, useChooseCilicaTranscription, useServerServices } from "./hooks";
import { relayConsent, relayProvider } from "./offers";

/** One offer, as either surface shows it. */
interface Offer {
  key: "transcription" | "ai";
  title: string;
  description: string;
  inUse: boolean;
  action: string;
  busy: boolean;
  onChoose: () => void;
}

/** The offers to show, with the consent dialog for Cilica Cloud. */
function useOffers(device: string) {
  const services = useServerServices();
  const { data: settings } = useSettings();
  const chooseTranscription = useChooseCilicaTranscription();
  const chooseAssistant = useChooseCilicaAssistant();
  const [confirming, setConfirming] = useState(false);
  const server = services.server ?? "your server";

  const offers: Offer[] = [];
  if (services.transcription.kind === "available") {
    offers.push({
      key: "transcription",
      title: "Use Cilica Cloud for transcription",
      description: `Better live text on any computer: ${relayProvider(services.relay)} transcribes through ${server}, in your plan. Transcribing on ${device} with Whisper stays available.`,
      inUse: settings?.transcription.engine === "cilica_cloud",
      action: "Use Cilica Cloud",
      busy: chooseTranscription.isPending,
      onChoose: () => setConfirming(true),
    });
  }
  if (services.ai.kind === "available") {
    offers.push({
      key: "ai",
      title: "Use Cilica's own models",
      description: `Cilica answers and writes summaries with models from ${server}, in your plan. No API key needed. Your own key or a local model stays available in Settings › AI.`,
      inUse: settings ? usesCilica(settings.ai) : false,
      action: "Use them",
      busy: chooseAssistant.isPending,
      onChoose: () => chooseAssistant.mutate(null),
    });
  }

  const consent = relayConsent(services.relay, services.server);
  const dialog = (
    <ConfirmDialog
      open={confirming}
      onOpenChange={setConfirming}
      title={consent.title}
      body={consent.body}
      confirmLabel={consent.confirm}
      cancelLabel={`Keep it on ${device}`}
      onConfirm={() => {
        setConfirming(false);
        chooseTranscription.mutate();
      }}
    />
  );
  return { offers, dialog };
}

/** The button, or "In use" once chosen. */
function OfferControl({ offer, variant }: { offer: Offer; variant: "primary" | "secondary" }) {
  return offer.inUse ? (
    <Chip tone="success" icon={Check}>
      In use
    </Chip>
  ) : (
    <Button
      size={variant === "secondary" ? "sm" : undefined}
      variant={variant}
      loading={offer.busy}
      onClick={offer.onChoose}
    >
      {offer.action}
    </Button>
  );
}

/** In setup, under the account: one card per offer. */
export function SetupServiceOffers({ device }: { device: string }) {
  const { offers, dialog } = useOffers(device);
  if (offers.length === 0) return null;
  return (
    <>
      <SetupList>
        {offers.map((offer) => (
          <SetupCard
            key={offer.key}
            title={
              <span className="nt-model-name">
                <Icon icon={offer.key === "ai" ? Bot : AudioLines} size="sm" />
                {offer.title}
              </span>
            }
            description={offer.description}
            action={<OfferControl offer={offer} variant="secondary" />}
          />
        ))}
      </SetupList>
      {dialog}
    </>
  );
}

/** What choosing an offer means, under wherever the offers are shown in Settings. */
export const OFFERS_FOOTER =
  "Each is your choice. Signing out switches back to what you used before.";

/** In Settings › Account and sync's Plan group: one row per offer, or nothing. */
export function ServiceOfferRows() {
  const { offers, dialog } = useOffers("this computer");
  if (offers.length === 0) return null;
  return (
    <>
      {offers.map((offer) => (
        <SettingsRow
          key={offer.key}
          label={offer.title}
          description={offer.description}
          control={<OfferControl offer={offer} variant="secondary" />}
        />
      ))}
      {dialog}
    </>
  );
}
