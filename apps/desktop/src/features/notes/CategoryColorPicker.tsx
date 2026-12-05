/**
 * A category's custom colour: the colour picker in a popover, opened from the "Custom colour"
 * swatch in its menu (sidebar, graph). The sidebar dot and the graph follow the pick live; Use
 * colour (or Enter, or a click outside) keeps it; Cancel or Escape puts the old colour back.
 */
import { type ReactNode, useRef, useState } from "react";
import type { Category, CategoryColor } from "@/ipc/types";
import { ColorPicker, Popover, PopoverAnchor, PopoverContent, readColor } from "@/ui";
import { categoryColorCss, colorOf } from "./categoryColor";
import { usePreviewCategoryColor, useSetCategoryColor } from "./hooks";

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Where the picker starts when the category has no colour: the palette's blue. */
const START = "#437eb9";

/**
 * Opens the picker once the menu it was picked from has closed: the menu's own close would
 * otherwise put focus back on its trigger and close the popover straight away. Pass `onCustom` to
 * the menu's swatches and `onCloseAutoFocus` to the menu's content.
 */
export function useCustomColor() {
  const [open, setOpen] = useState(false);
  const pending = useRef(false);
  return {
    open,
    setOpen,
    onCustom: () => {
      pending.current = true;
    },
    onCloseAutoFocus: (event: Event) => {
      if (!pending.current) return;
      pending.current = false;
      event.preventDefault();
      setOpen(true);
    },
  };
}

/** The colour as `#rrggbb` as it shows now, in this theme (a palette colour is a CSS variable). */
function resolvedHex(category: Category): string {
  const css = categoryColorCss(category);
  if (!css) return START;
  if (css.startsWith("#")) return css;
  const probe = document.createElement("i");
  probe.style.color = css;
  document.body.append(probe);
  const rgb = getComputedStyle(probe).color;
  probe.remove();
  return readColor(rgb) ?? START;
}

export function CategoryColorPicker({
  category,
  open,
  onOpenChange,
  at,
  children,
}: {
  category: Category;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where to open when there is no trigger to hang from (the graph's node menu). */
  at?: ScreenPoint | null;
  /** The element it opens beside (the category's row). */
  children?: ReactNode;
}) {
  const preview = usePreviewCategoryColor();
  const setColor = useSetCategoryColor();
  // The colour it had when the picker opened, and the one shown now.
  const session = useRef<{ was: CategoryColor | null; start: string; hex: string } | null>(null);

  const close = (keep: boolean) => {
    const s = session.current;
    session.current = null;
    onOpenChange(false);
    if (!s) return;
    const color: CategoryColor = { kind: "custom", hex: s.hex };
    const unchanged = s.was?.kind === "custom" && s.was.hex === s.hex;
    if (!keep || unchanged) {
      preview(category.id, s.was);
      return;
    }
    setColor.mutate({ categoryId: category.id, color });
  };

  if (open && !session.current) {
    const hex = resolvedHex(category);
    session.current = { was: colorOf(category), start: hex, hex };
  }

  return (
    <Popover open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close(true))}>
      {children ? (
        <PopoverAnchor asChild>{children}</PopoverAnchor>
      ) : (
        at && (
          <PopoverAnchor asChild>
            <span className="nt-anchor-point" style={{ left: at.x, top: at.y }} aria-hidden />
          </PopoverAnchor>
        )
      )}
      {open && (
        <PopoverContent
          side="right"
          align="start"
          label={`${category.name}: custom colour`}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            close(false);
          }}
        >
          <ColorPicker
            value={session.current?.start ?? START}
            onChange={(hex) => {
              if (session.current) session.current.hex = hex;
              preview(category.id, { kind: "custom", hex });
            }}
            onApply={(hex) => {
              if (session.current) session.current.hex = hex;
              close(true);
            }}
            onCancel={() => close(false)}
          />
        </PopoverContent>
      )}
    </Popover>
  );
}
