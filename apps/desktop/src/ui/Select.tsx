/**
 * A compact choice from a list (input device, language, provider): a secondary button that opens
 * a strong-glass menu with a check on the current option.
 */
import { Check, ChevronsUpDown, type LucideIcon } from "lucide-react";
import { DropdownMenu as DM } from "radix-ui";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "./cn";
import { Icon } from "./Icon";

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  /** A second line under the label. */
  hint?: string;
}

export function SelectMenu<V extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
  variant = "secondary",
  align = "end",
  children,
}: {
  value: V;
  options: readonly SelectOption<V>[];
  onChange: (value: V) => void;
  /** Accessible name of the control. */
  label: string;
  disabled?: boolean;
  className?: string;
  /** `ghost` for a choice inside a row (a person's role in the share panel). */
  variant?: "secondary" | "ghost";
  /** Which edge of the trigger the menu lines up with. */
  align?: "start" | "end";
  /** Actions after the options, below a separator (`MenuItem`s): "Make owner", "Remove". */
  children?: ReactNode;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <DM.Root>
      <DM.Trigger asChild disabled={disabled}>
        <button
          type="button"
          className={cn("nt-btn nt-btn-sm nt-select", `nt-btn-${variant}`, className)}
          aria-label={`${label}: ${current?.label ?? ""}`}
        >
          <span className="nt-select-label">{current?.label ?? "Choose"}</span>
          <Icon icon={ChevronsUpDown} size="sm" className="nt-faint" />
        </button>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content
          align={align}
          sideOffset={6}
          collisionPadding={8}
          loop
          className="nt-menu nt-glass-strong nt-menu-layer"
          style={
            { "--origin": "var(--radix-dropdown-menu-content-transform-origin)" } as CSSProperties
          }
        >
          <DM.RadioGroup value={value} onValueChange={(v) => onChange(v as V)}>
            {options.map((o) => (
              <DM.RadioItem key={o.value} value={o.value} className="nt-menu-item nt-select-item">
                <span className="nt-select-check">
                  <DM.ItemIndicator>
                    <Icon icon={Check} size="sm" />
                  </DM.ItemIndicator>
                </span>
                <span className="nt-menu-label">
                  {o.label}
                  {o.hint && <span className="nt-select-hint">{o.hint}</span>}
                </span>
              </DM.RadioItem>
            ))}
          </DM.RadioGroup>
          {children && (
            <>
              <DM.Separator className="nt-menu-sep" />
              {children}
            </>
          )}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}

export interface RichSelectOption<V extends string> extends SelectOption<V> {
  icon?: LucideIcon;
  disabled?: boolean;
}

/**
 * A choice that names more than a word (a model and who serves it): a full-width field showing
 * the current option's icon, name and second line, opening a strong-glass menu as wide as it.
 */
export function RichSelect<V extends string>({
  value,
  options,
  onChange,
  label,
  placeholder = "Choose",
  placeholderHint,
  disabled,
  className,
}: {
  value: V | null;
  options: readonly RichSelectOption<V>[];
  onChange: (value: V) => void;
  /** Accessible name of the control. */
  label: string;
  /** Shown when no option is chosen. */
  placeholder?: string;
  placeholderHint?: string;
  disabled?: boolean;
  className?: string;
}) {
  const current = options.find((o) => o.value === value);
  const hint = current ? current.hint : placeholderHint;
  return (
    <DM.Root>
      <DM.Trigger asChild disabled={disabled}>
        <button
          type="button"
          className={cn("nt-rich-select", className)}
          aria-label={`${label}: ${current?.label ?? placeholder}`}
        >
          {current?.icon && <Icon icon={current.icon} size="sm" className="nt-rich-select-icon" />}
          <span className="nt-rich-select-text">
            <span className="nt-rich-select-label">{current?.label ?? placeholder}</span>
            {hint && <span className="nt-rich-select-hint">{hint}</span>}
          </span>
          <Icon icon={ChevronsUpDown} size="sm" className="nt-faint" />
        </button>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content
          align="start"
          sideOffset={6}
          collisionPadding={8}
          loop
          className="nt-menu nt-glass-strong nt-menu-layer nt-rich-select-menu"
          style={
            { "--origin": "var(--radix-dropdown-menu-content-transform-origin)" } as CSSProperties
          }
        >
          <DM.RadioGroup value={value ?? ""} onValueChange={(v) => onChange(v as V)}>
            {options.map((o) => (
              <DM.RadioItem
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className="nt-menu-item nt-select-item nt-rich-select-item"
              >
                {o.icon && <Icon icon={o.icon} size="sm" className="nt-rich-select-icon" />}
                <span className="nt-menu-label">
                  {o.label}
                  {o.hint && <span className="nt-select-hint">{o.hint}</span>}
                </span>
                <span className="nt-select-check">
                  <DM.ItemIndicator>
                    <Icon icon={Check} size="sm" />
                  </DM.ItemIndicator>
                </span>
              </DM.RadioItem>
            ))}
          </DM.RadioGroup>
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
