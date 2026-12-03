/**
 * Settings › AI › Cilica's own models: the signed-in server's models in one click (they become
 * the standard and small models; the earlier ones come back when the server's go), or what
 * stands in the way, and this month's usage while they're in use.
 */
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { openInBrowser } from "@/features/account/hooks";
import { useChooseCilicaAssistant } from "@/features/services/hooks";
import { aiUsage, type ServerServices, serviceProblem } from "@/features/services/offers";
import type { AiSettings } from "@/ipc/types";
import { usesCilica } from "@/lib/aiModels";
import { Button, Chip, Progress, SettingsGroup, SettingsRow } from "@/ui";

export function CilicaModelsGroup({ ai, services }: { ai: AiSettings; services: ServerServices }) {
  const choose = useChooseCilicaAssistant();
  const using = usesCilica(ai);
  const server = services.server ?? "your server";
  const problem = serviceProblem(services.ai, "Cilica's own models");
  const upgrade = services.ai.kind === "not_included" ? services.ai.upgradeUrl : null;
  const usage = using ? aiUsage(services) : null;
  const names = services.models.map((m) => m.display_name).join(", ");

  let control: ReactNode = null;
  if (using) {
    control = (
      <Chip tone="success" icon={Check}>
        In use
      </Chip>
    );
  } else if (upgrade) {
    control = (
      <Button size="sm" variant="secondary" onClick={() => openInBrowser(upgrade)}>
        Upgrade
      </Button>
    );
  } else if (!problem) {
    control = (
      <Button
        size="sm"
        variant="secondary"
        loading={choose.isPending}
        onClick={() => choose.mutate(null)}
      >
        Use them
      </Button>
    );
  }
  return (
    <SettingsGroup
      title="Cilica's own models"
      footer={
        usage
          ? "Replies already started always finish. Cilica tells you when you're close to the limit."
          : undefined
      }
    >
      <SettingsRow
        label={`Models from ${server}`}
        description={
          problem ??
          (using
            ? "Your standard model comes from the server, in your plan. Add its other models with the plus button under Models."
            : `${names}. In your plan, no API key needed. Your own models stay in the list.`)
        }
        control={control}
      />
      {usage && (
        <SettingsRow
          label="Used this month"
          description={usage.renews}
          control={
            <span className="nt-model-progress">
              {usage.fraction !== null && (
                <Progress value={usage.fraction} label="Cilica usage this month" />
              )}
              <span className="nt-faint nt-tnum">{usage.used}</span>
            </span>
          }
        />
      )}
    </SettingsGroup>
  );
}
