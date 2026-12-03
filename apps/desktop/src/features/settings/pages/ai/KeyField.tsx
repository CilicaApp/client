/**
 * The parts of Settings › AI that take a key: a field that hides what you paste until you ask to
 * see it, and the choice between a new key and one another model already uses.
 */
import { Eye, EyeOff, KeyRound } from "lucide-react";
import { useState } from "react";
import type { KeyChoice } from "@/lib/aiModels";
import { Field, IconButton, SegmentedControl, SelectMenu } from "@/ui";

export type KeyMode = "new" | "shared";

/** A key field. The key goes to the keychain on save and is never shown again. */
export function KeyField({
  id,
  value,
  onChange,
  placeholder,
  error,
  autoFocus,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  error?: string | null;
  autoFocus?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <Field
      id={id}
      type={shown ? "text" : "password"}
      icon={KeyRound}
      fieldClassName="nt-ai-key-field"
      value={value}
      placeholder={placeholder}
      error={error}
      autoFocus={autoFocus}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      trailing={
        <IconButton
          icon={shown ? EyeOff : Eye}
          label={shown ? "Hide key" : "Show key"}
          size="sm"
          tooltipSide="top"
          onClick={() => setShown(!shown)}
        />
      }
    />
  );
}

/** New key, or the same key as another model. Shown only when there is a key to share. */
export function KeyModeSwitch({
  mode,
  onChange,
  newLabel,
}: {
  mode: KeyMode;
  onChange: (mode: KeyMode) => void;
  newLabel: string;
}) {
  return (
    <SegmentedControl<KeyMode>
      label="Which key"
      value={mode}
      onChange={onChange}
      options={[
        { value: "new", label: newLabel },
        { value: "shared", label: "Use a saved key" },
      ]}
    />
  );
}

/** Which saved key to share. */
export function SharedKeyMenu({
  choices,
  value,
  onChange,
}: {
  choices: readonly KeyChoice[];
  value: string;
  onChange: (modelId: string) => void;
}) {
  return (
    <SelectMenu
      label="Saved key"
      className="nt-ai-key-menu"
      value={value}
      onChange={onChange}
      options={choices.map((c) => ({
        value: c.modelId,
        label: `Same key as ${c.label}`,
        hint: c.hint ? `Ends ${c.hint}` : undefined,
      }))}
    />
  );
}
