/**
 * The conversations menu: the dropdown behind the panel's title. Search, New conversation, the
 * conversation on screen, any still working (with the step they are on), recent ones (last reply,
 * message count, when they clear) and the ones with a kept answer. The line at the bottom names
 * the retention setting and opens it.
 */
import { Bookmark, Check, MessageSquare, Search, SquarePen } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useShortcut } from "@/app/keybinds";
import { openSettings } from "@/app/router";
import type { Thread } from "@/ipc/types";
import { relativeDate } from "@/lib/format";
import {
  ConversationEmpty,
  ConversationRow,
  ConversationSection,
  GhostChip,
  Icon,
  Kbd,
  PopoverContent,
  WorkingIcon,
} from "@/ui";
import type { Run } from "./activity";
import { conversationSub, retentionLine, sectionConversations } from "./conversations";
import { workKind } from "./turns";

export function ConversationsMenu({
  threads,
  runs,
  currentId,
  retentionDays,
  runLine,
  onNew,
  onOpen,
  onDelete,
  onClose,
}: {
  threads: Thread[];
  runs: Record<string, Run>;
  currentId: string | null;
  retentionDays: number;
  /** A running conversation's newest step, as one line. */
  runLine: (run: Run) => string;
  onNew: () => void;
  onOpen: (threadId: string) => void;
  onDelete: (thread: Thread) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const newKeys = useShortcut("assistant.newThread");
  const running = useMemo(() => new Set(Object.keys(runs)), [runs]);
  const searching = query.trim().length > 0;
  const current = threads.find((t) => t.id === currentId);
  const sections = sectionConversations(
    // The conversation on screen has its own section while you are not searching.
    searching ? threads : threads.filter((t) => t.id !== currentId || running.has(t.id)),
    running,
    query,
  );
  const empty =
    sections.working.length + sections.recent.length + sections.kept.length === 0 && searching;

  const row = (thread: Thread, icon: ReactNode) => {
    const run = runs[thread.id];
    const sub = conversationSub(thread, retentionDays);
    return (
      <ConversationRow
        key={thread.id}
        icon={
          run ? (
            <WorkingIcon kind={workKind(run.step?.tool)} live />
          ) : thread.id === currentId ? (
            <Icon icon={Check} size="sm" />
          ) : (
            icon
          )
        }
        title={thread.title || "New conversation"}
        when={run ? "Now" : relativeDate(thread.updated_at)}
        line={run ? runLine(run) : thread.last_reply || undefined}
        sub={sub.text}
        soon={sub.soon}
        live={Boolean(run)}
        onOpen={() => {
          onOpen(thread.id);
          onClose();
        }}
        // A conversation still working is stopped first, in the conversation itself.
        onDelete={run ? undefined : () => onDelete(thread)}
      />
    );
  };
  const message = <Icon icon={MessageSquare} size="sm" />;

  return (
    <PopoverContent align="center" className="nt-conv-menu" label="Conversations">
      <label className="nt-conv-find">
        <Icon icon={Search} size="sm" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a conversation"
          aria-label="Find a conversation"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <div className="nt-conv-list">
        {!searching && (
          <ConversationRow
            icon={<Icon icon={SquarePen} size="sm" />}
            title="New conversation"
            when={<Kbd keys={newKeys} />}
            onOpen={() => {
              onNew();
              onClose();
            }}
          />
        )}
        {!searching && current && !running.has(current.id) && (
          <ConversationSection label="This conversation">
            {row(current, message)}
          </ConversationSection>
        )}
        {sections.working.length > 0 && (
          <ConversationSection label="Working now">
            {sections.working.map((t) => row(t, message))}
          </ConversationSection>
        )}
        {sections.recent.length > 0 && (
          <ConversationSection label="Recent">
            {sections.recent.map((t) => row(t, message))}
          </ConversationSection>
        )}
        {sections.kept.length > 0 && (
          <ConversationSection label="Kept">
            {sections.kept.map((t) => row(t, <Icon icon={Bookmark} size="sm" />))}
          </ConversationSection>
        )}
        {empty && <ConversationEmpty>No conversation mentions “{query.trim()}”.</ConversationEmpty>}
      </div>
      <footer className="nt-conv-foot">
        <span>{retentionLine(retentionDays)}</span>
        <GhostChip
          onClick={() => {
            openSettings("cilica");
            onClose();
          }}
        >
          Change
        </GhostChip>
      </footer>
    </PopoverContent>
  );
}
