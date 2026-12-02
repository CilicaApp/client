/**
 * Settings rows shared between pages: an API key that goes straight to the keychain (never shown
 * again), a text setting that saves on Enter or blur, and a duration (Settings › Tabs).
 */
import { Check, CircleAlert, KeyRound } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toAppError } from "@/ipc/client";
import { Button, Field, Icon, SelectMenu, type SelectOption, SettingsRow } from "@/ui";

/** What saving a key found out. */
export interface KeyCheck {
  ok: boolean;
  message: string;
}

/** The key goes straight to the keychain and is never shown again; we only learn whether it works. */
export function KeyRow({
  hasKey,
  saving,
  clearing,
  onSave,
  onClear,
  label = "API key",
  description,
}: {
  hasKey: boolean;
  saving: boolean;
  clearing: boolean;
  /** Save and check the key; resolves with what the check found. Rejects when it was not saved. */
  onSave: (key: string) => Promise<KeyCheck>;
  onClear: () => void;
  label?: string;
  /** Shown when there is no result to report. */
  description?: string;
}) {
  const id = useId();
  const [key, setKey] = useState("");
  const [result, setResult] = useState<KeyCheck | null>(null);
  const submit = () => {
    const trimmed = key.trim();
    if (!trimmed) return;
    setResult(null);
    onSave(trimmed).then(
      (check) => {
        setKey("");
        setResult(check);
      },
      (error: unknown) => setResult({ ok: false, message: toAppError(error).message }),
    );
  };
  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={
        result ? (
          <span className={result.ok ? "nt-key-ok" : "nt-key-bad"} role="status">
            <Icon icon={result.ok ? Check : CircleAlert} size="sm" />
            {result.message}
          </span>
        ) : hasKey ? (
          "A key is saved in your keychain. Paste a new one to replace it."
        ) : (
          (description ?? "Stored in your system keychain, never in Cilica's files.")
        )
      }
      control={
        <span className="nt-key-control">
          <Field
            id={id}
            size="sm"
            type="password"
            icon={KeyRound}
            className="nt-setting-field"
            value={key}
            placeholder={hasKey ? "Saved in keychain" : "Paste your key"}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
          <Button
            size="sm"
            variant="primary"
            disabled={!key.trim()}
            loading={saving}
            onClick={submit}
          >
            {hasKey ? "Replace key" : "Save key"}
          </Button>
          {hasKey && !key && (
            <Button size="sm" variant="ghost" loading={clearing} onClick={onClear}>
              Remove
            </Button>
          )}
        </span>
      }
    />
  );
}

/** A text setting that saves on Enter or blur. */
export function TextSetting({
  label,
  description,
  value,
  placeholder,
  onSave,
}: {
  label: string;
  description?: string;
  value: string;
  placeholder: string;
  onSave: (value: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => draft !== value && onSave(draft);
  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={description}
      control={
        <Field
          id={id}
          size="sm"
          className="nt-setting-field"
          value={draft}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
        />
      }
    />
  );
}

type DurationUnit = "minutes" | "hours" | "days" | "never";
const UNIT_MINUTES: Record<Exclude<DurationUnit, "never">, number> = {
  minutes: 1,
  hours: 60,
  days: 24 * 60,
};

/** A length of time in minutes, shown in the largest unit it fills evenly. 0 reads as Never. */
export function splitMinutes(total: number): { amount: number; unit: DurationUnit } {
  if (total <= 0) return { amount: 1, unit: "never" };
  if (total % UNIT_MINUTES.days === 0) return { amount: total / UNIT_MINUTES.days, unit: "days" };
  if (total % UNIT_MINUTES.hours === 0)
    return { amount: total / UNIT_MINUTES.hours, unit: "hours" };
  return { amount: total, unit: "minutes" };
}

/**
 * A duration setting: a number and its unit (minutes, hours, days), saved in minutes. With
 * `allowNever`, the unit menu also offers Never (saved as 0).
 */
export function DurationSetting({
  label,
  description,
  minutes,
  allowNever = false,
  disabled = false,
  onChange,
}: {
  label: string;
  description?: string;
  minutes: number;
  allowNever?: boolean;
  disabled?: boolean;
  onChange: (minutes: number) => void;
}) {
  const id = useId();
  const current = splitMinutes(minutes);
  const [draft, setDraft] = useState(String(current.amount));
  useEffect(() => setDraft(String(splitMinutes(minutes).amount)), [minutes]);
  const never = current.unit === "never";
  const save = (amount: number, unit: DurationUnit) => {
    if (unit === "never") return onChange(0);
    const whole = Math.max(1, Math.min(999, Math.round(amount) || 1));
    onChange(whole * UNIT_MINUTES[unit]);
  };
  const units: SelectOption<DurationUnit>[] = [
    { value: "minutes", label: "Minutes" },
    { value: "hours", label: "Hours" },
    { value: "days", label: "Days" },
    ...(allowNever ? [{ value: "never" as const, label: "Never" }] : []),
  ];
  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={description}
      control={
        <span className="nt-duration">
          {!never && (
            <Field
              id={id}
              size="sm"
              type="number"
              min={1}
              max={999}
              inputMode="numeric"
              className="nt-duration-amount"
              aria-label={`${label}, amount`}
              disabled={disabled}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => save(Number(draft), current.unit)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  save(Number(draft), current.unit);
                }
              }}
            />
          )}
          <SelectMenu
            label={`${label}, unit`}
            value={current.unit}
            options={units}
            disabled={disabled}
            onChange={(unit) => save(never ? 1 : Number(draft), unit)}
          />
        </span>
      }
    />
  );
}
