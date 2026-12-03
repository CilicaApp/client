/**
 * Menus: dropdowns (`Menu*`) and context menus (`ContextMenu*`), both on Radix with the same look.
 * Strong glass, 30px items, shortcuts right-aligned, destructive items last after a separator.
 * They open from the trigger or pointer (Radix transform origin) with `--spring-snappy`.
 */
import type { LucideIcon } from "lucide-react";
import { Check } from "lucide-react";
import { ContextMenu as CM, DropdownMenu as DM } from "radix-ui";
import { type CSSProperties, type ReactNode, useState } from "react";
import { cn } from "./cn";
import { Icon, type IconMotion } from "./Icon";
import { Kbd } from "./Kbd";
import { SWATCH_COLORS, swatchColor, swatchName } from "./Swatch";

interface ItemProps {
  icon?: LucideIcon;
  iconMotion?: IconMotion;
  shortcut?: readonly string[];
  /** A few quiet words on the right ("Fastest", "Your key"). */
  hint?: string;
  /** This is the one in use: a tick takes the hint's place. */
  checked?: boolean;
  /** A colour dot instead of an icon (a person's speaker colour). */
  dot?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: (event: Event) => void;
  children: ReactNode;
}

export function MenuItemBody({
  icon,
  iconMotion,
  shortcut,
  hint,
  checked,
  dot,
  children,
}: ItemProps) {
  return (
    <>
      {dot ? (
        <i className="nt-menu-dot" style={{ "--dot": dot } as CSSProperties} />
      ) : icon ? (
        <Icon icon={icon} size="sm" motion={iconMotion} />
      ) : (
        <span className="nt-menu-gap" />
      )}
      <span className="nt-menu-label">{children}</span>
      {checked ? (
        <Icon icon={Check} size="sm" className="nt-menu-check" />
      ) : (
        hint && <span className="nt-menu-hint">{hint}</span>
      )}
      {shortcut && <Kbd keys={shortcut} />}
    </>
  );
}

const itemClass = (danger?: boolean) =>
  cn("nt-menu-item nt-anim-host nt-anim", danger && "nt-menu-item-danger");

// ───────── Dropdown ─────────

export const Menu = DM.Root;
export const MenuTrigger = DM.Trigger;

export function MenuContent({
  children,
  align = "end",
  side = "bottom",
  className,
  onCloseAutoFocus,
}: {
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  className?: string;
  /** Where focus goes when it closes (the trigger, unless this prevents it). */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <DM.Portal>
      <DM.Content
        align={align}
        onCloseAutoFocus={onCloseAutoFocus}
        side={side}
        sideOffset={6}
        collisionPadding={8}
        loop
        className={cn("nt-menu nt-glass-strong nt-menu-layer", className)}
        style={
          { "--origin": "var(--radix-dropdown-menu-content-transform-origin)" } as CSSProperties
        }
      >
        {children}
      </DM.Content>
    </DM.Portal>
  );
}

export function MenuItem({ danger, disabled, onSelect, ...rest }: ItemProps) {
  return (
    <DM.Item className={itemClass(danger)} disabled={disabled} onSelect={onSelect}>
      <MenuItemBody {...rest} />
    </DM.Item>
  );
}

export function MenuSeparator() {
  return <DM.Separator className="nt-menu-sep" />;
}

/**
 * A small set of choices side by side inside a menu (what a column shows underneath). Each is a
 * radio item, so ↑/↓ still walk through them; picking one keeps the menu open.
 */
export function MenuSegments<V extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: V; label: string }[];
  value: V;
  onChange: (value: V) => void;
}) {
  return (
    <DM.RadioGroup
      className="nt-menu-segments"
      aria-label={label}
      value={value}
      onValueChange={(next) => onChange(next as V)}
    >
      {options.map((option) => (
        <DM.RadioItem
          key={option.value}
          value={option.value}
          className="nt-menu-segment"
          onSelect={(event) => event.preventDefault()}
        >
          {option.label}
        </DM.RadioItem>
      ))}
    </DM.RadioGroup>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <DM.Label className="nt-menu-heading">{children}</DM.Label>;
}

/** A line under a menu's heading that says what its choices are for. */
export function MenuNote({ children }: { children: ReactNode }) {
  return <p className="nt-menu-note">{children}</p>;
}

export function MenuSub({
  label,
  icon,
  iconMotion,
  children,
}: {
  label: string;
  icon?: LucideIcon;
  iconMotion?: IconMotion;
  children: ReactNode;
}) {
  return (
    <DM.Sub>
      <DM.SubTrigger className={cn(itemClass(), "nt-menu-subtrigger")}>
        <MenuItemBody icon={icon} iconMotion={iconMotion}>
          {label}
        </MenuItemBody>
      </DM.SubTrigger>
      <DM.Portal>
        <DM.SubContent
          sideOffset={4}
          collisionPadding={8}
          className="nt-menu nt-glass-strong nt-menu-layer"
          style={
            { "--origin": "var(--radix-dropdown-menu-content-transform-origin)" } as CSSProperties
          }
        >
          {children}
        </DM.SubContent>
      </DM.Portal>
    </DM.Sub>
  );
}

// ───────── Context menu ─────────

export const ContextMenu = CM.Root;
export const ContextMenuTrigger = CM.Trigger;

export function ContextMenuContent({ children }: { children: ReactNode }) {
  return (
    <CM.Portal>
      <CM.Content
        collisionPadding={8}
        loop
        className="nt-menu nt-glass-strong nt-menu-layer"
        style={
          { "--origin": "var(--radix-context-menu-content-transform-origin)" } as CSSProperties
        }
      >
        {children}
      </CM.Content>
    </CM.Portal>
  );
}

export function ContextMenuItem({ danger, disabled, onSelect, ...rest }: ItemProps) {
  return (
    <CM.Item className={itemClass(danger)} disabled={disabled} onSelect={onSelect}>
      <MenuItemBody {...rest} />
    </CM.Item>
  );
}

export function ContextMenuSeparator() {
  return <CM.Separator className="nt-menu-sep" />;
}

export function ContextMenuSub({
  label,
  icon,
  iconMotion,
  children,
}: {
  label: string;
  icon?: LucideIcon;
  iconMotion?: IconMotion;
  children: ReactNode;
}) {
  return (
    <CM.Sub>
      <CM.SubTrigger className={cn(itemClass(), "nt-menu-subtrigger")}>
        <MenuItemBody icon={icon} iconMotion={iconMotion}>
          {label}
        </MenuItemBody>
      </CM.SubTrigger>
      <CM.Portal>
        <CM.SubContent
          sideOffset={4}
          collisionPadding={8}
          className="nt-menu nt-glass-strong nt-menu-layer"
          style={
            { "--origin": "var(--radix-context-menu-content-transform-origin)" } as CSSProperties
          }
        >
          {children}
        </CM.SubContent>
      </CM.Portal>
    </CM.Sub>
  );
}

interface SwatchesProps {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
}

/**
 * A row of colour circles inside a menu, with "No colour" first. The heading names the colour
 * under the pointer (or the one picked). Each is a radio item, so ↑/↓ walk through them; picking
 * one closes the menu. `MenuSwatches` for a dropdown, `ContextMenuSwatches` for a context menu.
 */
function Swatches({ kit, label, value, onChange }: SwatchesProps & { kit: typeof CM | typeof DM }) {
  const [hovered, setHovered] = useState<string | null>(null);
  const options = [{ index: 0, name: "No colour" }, ...SWATCH_COLORS];
  return (
    <kit.Group onPointerLeave={() => setHovered(null)} onBlur={() => setHovered(null)}>
      <kit.Label className="nt-menu-heading nt-menu-swatches-heading">
        <span>{label}</span>
        <span className="nt-menu-swatches-name">{hovered ?? swatchName(value) ?? ""}</span>
      </kit.Label>
      <kit.RadioGroup
        className="nt-menu-swatches"
        aria-label={label}
        value={String(value ?? 0)}
        onValueChange={(next) => onChange(Number(next) || null)}
      >
        {options.map(({ index, name }, i) => (
          <kit.RadioItem
            key={index}
            value={String(index)}
            aria-label={name}
            className="nt-menu-swatch nt-dot-pop"
            data-none={index === 0 || undefined}
            style={
              {
                "--swatch": index ? swatchColor(index) : undefined,
                "--i": i,
              } as CSSProperties
            }
            onFocus={() => setHovered(name)}
          />
        ))}
      </kit.RadioGroup>
    </kit.Group>
  );
}

export function MenuSwatches(props: SwatchesProps) {
  return <Swatches kit={DM} {...props} />;
}

export function ContextMenuSwatches(props: SwatchesProps) {
  return <Swatches kit={CM} {...props} />;
}
