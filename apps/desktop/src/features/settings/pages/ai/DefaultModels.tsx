/**
 * Settings › AI › Default models: which model answers in Cilica's panel and writes meeting notes
 * (standard), and which does the quick background work (small).
 */
import { TriangleAlert } from "lucide-react";
import { useAiModels } from "@/features/assistant/hooks";
import type { AiModel, AiSettings } from "@/ipc/types";
import { canBeSmall } from "@/lib/aiModels";
import { Chip, Icon, RichSelect, SettingsGroup } from "@/ui";
import { useUpdateSettings } from "../../hooks";
import { modelIcon } from "./providers";

const ROLES = [
  {
    key: "model_id",
    title: "Standard model",
    description:
      "Answers in Cilica's panel and writes meeting notes. Pick your most capable model.",
    uses: ["Assistant", "Meeting notes", "Note edits"],
  },
  {
    key: "small_model_id",
    title: "Small model",
    description: "Quick work in the background. A small, fast model is enough and costs less.",
    uses: ["Conversation titles", "Suggestions", "Note previews"],
  },
] as const;

export function DefaultModelsGroup({ ai }: { ai: AiSettings }) {
  const { patch } = useUpdateSettings();
  const { data: statuses } = useAiModels();
  const statusOf = (id: string) => statuses?.find((s) => s.id === id);
  const name = (m: AiModel) =>
    statusOf(m.id)?.name ??
    (m.name?.trim() || (m.provider === "claude_code" ? "Claude Code" : m.model));
  const noSmall = ai.models.length > 0 && !ai.models.some(canBeSmall);

  return (
    <SettingsGroup
      title="Default models"
      bare
      footer="You can switch the standard model from Cilica's panel too. Without a small model, Cilica uses the standard one."
    >
      <div className="nt-ai-roles">
        {ROLES.map((role) => {
          const small = role.key === "small_model_id";
          const chosen = ai.models.find((m) => m.id === ai[role.key]);
          return (
            <div key={role.key} className="nt-card nt-ai-role">
              <div>
                <h3 className="nt-ai-role-title">{role.title}</h3>
                <p className="nt-ai-role-desc">{role.description}</p>
              </div>
              <div className="nt-ai-uses">
                {role.uses.map((use) => (
                  <Chip key={use}>{use}</Chip>
                ))}
              </div>
              <RichSelect
                label={role.title}
                className="nt-ai-role-select"
                value={chosen && (!small || canBeSmall(chosen)) ? chosen.id : null}
                disabled={ai.models.length === 0}
                placeholder={
                  ai.models.length === 0
                    ? "Add a model first"
                    : small && noSmall
                      ? "Off"
                      : "Choose a model"
                }
                placeholderHint={
                  small && ai.models.length > 0 ? "Cilica uses the standard model" : undefined
                }
                onChange={(id) => patch("ai", { [role.key]: id })}
                options={ai.models.map((m) => {
                  const status = statusOf(m.id);
                  const tooSlow = small && !canBeSmall(m);
                  return {
                    value: m.id,
                    label: name(m),
                    icon: modelIcon(m),
                    disabled: tooSlow,
                    hint: tooSlow
                      ? "Too slow for small tasks"
                      : status
                        ? `${status.provider_name}${status.ready ? "" : ", not ready"}`
                        : undefined,
                  };
                })}
              />
              {small && noSmall && (
                <p className="nt-ai-role-warn">
                  <Icon icon={TriangleAlert} size="sm" />
                  Claude Code is too slow for small tasks, so these are off. Add another model to
                  turn them on.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </SettingsGroup>
  );
}
