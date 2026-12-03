/**
 * The menu on a table column (the button in its header cell): sort it, pick what shows under it
 * (a column of numbers), insert a column either side, or delete it.
 */
import type { Editor } from "@tiptap/core";
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  BetweenVerticalEnd,
  BetweenVerticalStart,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSegments,
  MenuSeparator,
  MenuTrigger,
} from "@/ui";
import {
  addColumn,
  CALCS,
  type Calc,
  type ColumnMenuTarget,
  calcOf,
  deleteColumn,
  sortLabels,
} from "./editor/tableTools";

export function TableColumnMenu({
  editor,
  target,
  onClose,
}: {
  editor: Editor | null;
  target: ColumnMenuTarget | null;
  onClose: () => void;
}) {
  if (!editor || !target) return null;
  // Keyed so each opening starts from that column's own choice.
  return (
    <ColumnMenu
      key={`${target.table}:${target.column}`}
      editor={editor}
      target={target}
      onClose={onClose}
    />
  );
}

function ColumnMenu({
  editor,
  target,
  onClose,
}: {
  editor: Editor;
  target: ColumnMenuTarget;
  onClose: () => void;
}) {
  const [calc, setCalc] = useState<Calc>(() =>
    calcOf(editor.state, target.table, target.name, target.numeric, target.percent),
  );
  const labels = sortLabels(target.numeric);
  const { anchor } = target;

  const close = (open: boolean) => {
    if (open) return;
    onClose();
    // Back to the note once the menu has gone.
    setTimeout(() => editor.isDestroyed || editor.view.focus());
  };

  return (
    <Menu open onOpenChange={close}>
      <MenuTrigger asChild>
        <span
          aria-hidden="true"
          style={{
            position: "fixed",
            left: anchor.left,
            top: anchor.top,
            width: anchor.width,
            height: anchor.height,
            pointerEvents: "none",
          }}
        />
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem
          icon={ArrowDownWideNarrow}
          onSelect={() => editor.commands.sortTable(target.table, target.column, "desc")}
        >
          {labels.desc}
        </MenuItem>
        <MenuItem
          icon={ArrowUpNarrowWide}
          onSelect={() => editor.commands.sortTable(target.table, target.column, "asc")}
        >
          {labels.asc}
        </MenuItem>
        {target.numeric && (
          <>
            <MenuSeparator />
            <MenuLabel>Under the column</MenuLabel>
            <MenuSegments
              label="Under the column"
              options={CALCS}
              value={calc}
              onChange={(next) => {
                setCalc(next);
                editor.commands.setColumnCalc(target.table, target.name, next);
              }}
            />
          </>
        )}
        <MenuSeparator />
        <MenuItem
          icon={BetweenVerticalStart}
          onSelect={() => addColumn(editor, target.table, target.column, "left")}
        >
          Insert column left
        </MenuItem>
        <MenuItem
          icon={BetweenVerticalEnd}
          onSelect={() => addColumn(editor, target.table, target.column, "right")}
        >
          Insert column right
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          icon={Trash2}
          danger
          onSelect={() => deleteColumn(editor, target.table, target.column)}
        >
          Delete column
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
