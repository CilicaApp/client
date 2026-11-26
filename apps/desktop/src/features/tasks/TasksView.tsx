/**
 * Scheduled tasks (spec › Scheduled tasks): each task with its schedule, next run, a status dot
 * and its waiting suggestions; create and edit, turn on or off, run now. A run opens as a report.
 */

import { CalendarClock, Cloud, Ellipsis, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useState } from "react";
import { ShortcutTip } from "@/app/keybinds";
import { reducedTransition, springs, tweens } from "@/app/motion";
import { navigate } from "@/app/router";
import { useEncryptionStatus } from "@/features/account/useEncryption";
import { useCategories } from "@/features/notes/hooks";
import { CanvasBand } from "@/features/shell/CanvasBand";
import type { Task } from "@/ipc/types";
import { dayAndTime, relativeDate } from "@/lib/format";
import {
  Button,
  ConfirmDialog,
  CountBadge,
  Crumb,
  EmptyState,
  IconButton,
  ListItem,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  PageColumn,
  ScrollArea,
  Shimmer,
  SkeletonText,
  StatusDot,
  type StatusTone,
  Switch,
  Tooltip,
  ViewLayer,
} from "@/ui";
import {
  useDeleteTask,
  useRemoteTasks,
  useRunOnServer,
  useRunTaskNow,
  useTaskRunEvents,
  useTasks,
  useToggleTask,
} from "./hooks";
import { ReportView } from "./ReportView";
import { needsApproval, remoteState, runsElsewhere, serverLine, serverRunLine } from "./runner";
import { ServerConsent } from "./ServerConsent";
import { describeSchedule, describeScope } from "./schedule";
import { TaskDialog } from "./TaskDialog";

export function TasksView({ taskRunId }: { taskRunId?: string }) {
  useTaskRunEvents();
  if (taskRunId) return <ReportView runId={taskRunId} />;
  return <TaskList />;
}

/** How a task stands, for its row and the command palette. */
export function taskStatus(task: Task): { tone: StatusTone; label: string } {
  if (task.last_run?.status === "running") return { tone: "running", label: "Running" };
  if (!task.enabled) return { tone: "neutral", label: "Off" };
  if (task.last_run?.status === "failed") return { tone: "danger", label: "Last run failed" };
  if (task.last_run?.status === "succeeded") return { tone: "success", label: "Last run finished" };
  return { tone: "neutral", label: "Not run yet" };
}

function TaskList() {
  const reduced = useReducedMotion();
  const { data: tasks = [], isLoading } = useTasks();
  const { data: categories = [] } = useCategories();
  const toggle = useToggleTask();
  const run = useRunTaskNow();
  const remove = useDeleteTask();
  const [editing, setEditing] = useState<{ task: Task | null } | null>(null);
  const [confirm, setConfirm] = useState<Task | null>(null);
  const { data: encryption } = useEncryptionStatus();
  const { data: remote } = useRemoteTasks(encryption?.type === "ready");
  const runOnServer = useRunOnServer();
  /** A server-run task waiting for the person's OK before the server gets a key. */
  const [consent, setConsent] = useState<{ task: Task; enable: boolean } | null>(null);

  /** Turns a task on or off; a server-run task asks first before the server gets a key again. */
  const setEnabled = (task: Task, enabled: boolean) => {
    if (enabled && task.runner.on_server) setConsent({ task, enable: true });
    else toggle.mutate({ task, enabled });
  };

  /** After the person agreed: turn it on if needed, then hand the server a key. */
  const agree = ({ task, enable }: { task: Task; enable: boolean }) => {
    const allowNewRunner = remote?.runner_changed ?? false;
    if (!enable) return runOnServer.mutate({ taskId: task.id, allowNewRunner });
    toggle.mutate(
      { task, enabled: true },
      { onSuccess: () => runOnServer.mutate({ taskId: task.id, allowNewRunner }) },
    );
  };

  return (
    <ViewLayer>
      <CanvasBand
        start={<Crumb parts={["Scheduled tasks"]} />}
        end={
          <Button
            size="sm"
            variant="secondary"
            icon={Plus}
            iconMotion="plus"
            onClick={() => setEditing({ task: null })}
          >
            New task
          </Button>
        }
      />
      <ScrollArea>
        <PageColumn>
          <header className="nt-page-head">
            <div>
              <h1 className="t-title">Scheduled tasks</h1>
              <p className="t-callout">
                Cilica works through your notes on a schedule and leaves suggestions for you to
                approve. Tasks never run while you are recording.
              </p>
            </div>
          </header>
          {isLoading ? (
            <SkeletonText lines={4} />
          ) : tasks.length === 0 ? (
            <EmptyState
              art="tasks"
              title="No scheduled tasks"
              tip={
                <ShortcutTip action="assistant.newThread">Or ask Cilica to set one up</ShortcutTip>
              }
              actions={
                <Button
                  variant="primary"
                  icon={Plus}
                  iconMotion="plus"
                  onClick={() => setEditing({ task: null })}
                >
                  New task
                </Button>
              }
            >
              Ask Cilica to tidy, summarise or review your notes every few days.
            </EmptyState>
          ) : (
            <div className="nt-list">
              <AnimatePresence initial={false}>
                {tasks.map((task) => {
                  const server = task.runner.on_server ? remoteState(remote, task.id) : null;
                  const serverRun = serverRunLine(server);
                  const s = serverRun
                    ? { tone: "running" as const, label: serverRun }
                    : task.enabled && server?.state === "paused"
                      ? { tone: "neutral" as const, label: "Paused by your plan" }
                      : taskStatus(task);
                  const running = task.last_run?.status === "running" || serverRun !== null;
                  const lastRun = task.last_run;
                  const openReport = () =>
                    lastRun && !running && navigate({ name: "tasks", taskRunId: lastRun.id });
                  return (
                    <motion.div
                      key={task.id}
                      className="nt-task-item"
                      layout="position"
                      initial={false}
                      exit={{ opacity: 0, x: reduced ? 0 : 8, transition: tweens.exit }}
                      transition={reduced ? reducedTransition : springs.smooth}
                    >
                      <ListItem
                        className="nt-task-row"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && e.key === "Enter") openReport();
                        }}
                        heading={
                          <span className="nt-task-title">
                            <StatusDot tone={s.tone} label={s.label} />
                            <span className="nt-task-name">{task.name}</span>
                            {task.pending_count > 0 && lastRun && (
                              <button type="button" className="nt-badge-btn" onClick={openReport}>
                                <CountBadge>
                                  {task.pending_count === 1
                                    ? "1 proposal"
                                    : `${task.pending_count} proposals`}
                                </CountBadge>
                              </button>
                            )}
                          </span>
                        }
                        meta={
                          running ? (
                            <Shimmer>{serverRun ?? "Running now…"}</Shimmer>
                          ) : (
                            [
                              describeSchedule(task.schedule),
                              describeScope(task.scope, categories),
                              !task.enabled
                                ? "Off"
                                : task.runner.on_server
                                  ? serverLine(remoteState(remote, task.id))
                                  : (runsElsewhere(task.runner) ??
                                    (task.next_run_at
                                      ? `Next ${dayAndTime(task.next_run_at)}`
                                      : null)),
                              lastRun?.finished_at
                                ? `Last ran ${relativeDate(lastRun.finished_at)}${lastRun.on_server ? " on the server" : ""}`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          )
                        }
                        actions={
                          <>
                            {lastRun && !running && (
                              <Button size="sm" variant="ghost" onClick={openReport}>
                                View report
                              </Button>
                            )}
                            <Tooltip label="Run now" side="top">
                              <Button
                                size="sm"
                                variant="secondary"
                                icon={Play}
                                loading={run.isPending && run.variables === task.id}
                                disabled={running}
                                onClick={() => run.mutate(task.id)}
                                aria-label={`Run ${task.name} now`}
                              >
                                Run now
                              </Button>
                            </Tooltip>
                            <Menu>
                              <MenuTrigger asChild>
                                <IconButton icon={Ellipsis} label={`More for ${task.name}`} />
                              </MenuTrigger>
                              <MenuContent>
                                <MenuItem icon={Pencil} onSelect={() => setEditing({ task })}>
                                  Edit
                                </MenuItem>
                                {task.enabled &&
                                  needsApproval(remoteState(remote, task.id), task.runner) && (
                                    <MenuItem
                                      icon={Cloud}
                                      onSelect={() => setConsent({ task, enable: false })}
                                    >
                                      Turn on server runs
                                    </MenuItem>
                                  )}
                                <MenuItem
                                  icon={CalendarClock}
                                  iconMotion="clock"
                                  disabled={!lastRun || running}
                                  onSelect={openReport}
                                >
                                  Latest report
                                </MenuItem>
                                {!task.is_default && (
                                  <>
                                    <MenuSeparator />
                                    <MenuItem
                                      icon={Trash2}
                                      iconMotion="trash"
                                      danger
                                      onSelect={() => setConfirm(task)}
                                    >
                                      Delete
                                    </MenuItem>
                                  </>
                                )}
                              </MenuContent>
                            </Menu>
                          </>
                        }
                      />
                      <span className="nt-task-switch">
                        <Switch
                          label={`${task.name} on schedule`}
                          checked={task.enabled}
                          onCheckedChange={(enabled) => setEnabled(task, enabled)}
                        />
                      </span>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          )}
          {tasks.some((t) => t.is_default) && (
            <p className="nt-settings-foot">
              Notes review is built in. You can edit it or turn it off, but not delete it.
            </p>
          )}
        </PageColumn>
      </ScrollArea>
      <TaskDialog
        open={editing !== null}
        task={editing?.task ?? null}
        onOpenChange={(o) => !o && setEditing(null)}
      />
      <ServerConsent
        open={consent !== null}
        onOpenChange={(o) => !o && setConsent(null)}
        taskName={consent?.task.name ?? ""}
        scope={consent?.task.scope ?? { type: "all_notes" }}
        categories={categories}
        info={remote}
        onConfirm={() => consent && agree(consent)}
      />
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        destructive
        title={`Delete ${confirm?.name ?? "this task"}?`}
        body="It stops running. Suggestions it already made stay in their reports until you answer them."
        confirmLabel="Delete task"
        onConfirm={() => confirm && remove.mutate(confirm.id)}
      />
    </ViewLayer>
  );
}
