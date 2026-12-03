/**
 * Where a scheduled task runs (spec › Scheduled tasks): tasks sync to every computer of the
 * account, and only the one named in `task.runner` runs it on schedule, or the Cilica server,
 * which runs it while every computer may be off. These helpers word that for the task list, pick
 * the choices for the task's settings, and write the agreement shown before the server is handed
 * a key to the person's notes.
 */
import type {
  AccountDevice,
  Category,
  RemoteTaskInfo,
  RemoteTasksInfo,
  TaskRunner,
  TaskScope,
} from "@/ipc/types";
import { dayAndTime } from "@/lib/format";

/** The runner id for the server, as the backend names it. */
export const SERVER_RUNNER = "cilica-server";

/** One choice in "Runs on". */
export interface RunnerOption {
  value: string;
  label: string;
}

/** A device as "Runs on" names it: this one is "This computer". */
function deviceLabel(device: AccountDevice): string {
  return device.this_device ? "This computer" : device.name;
}

/** The runner's name, for people: this computer, the server, the name it was chosen with, or a plain fallback. */
export function runnerName(runner: TaskRunner): string {
  if (runner.on_server) return "the Cilica server";
  if (runner.here) return "this computer";
  return runner.device_name ?? "another computer";
}

/** The task list's line for a task another computer or the server runs, or `null` when it runs here. */
export function runsElsewhere(runner: TaskRunner): string | null {
  return runner.here ? null : `Runs on ${runnerName(runner)}`;
}

/**
 * The choices for "Runs on": the account's current, verified devices, this computer first, then
 * the Cilica server when it can run tasks (or already runs this one). A runner the list doesn't
 * have (offline, or not listed yet) stays as a choice so the select shows it. Empty when there
 * is nothing to choose.
 */
export function runnerOptions(
  devices: AccountDevice[],
  runner: TaskRunner,
  serverAvailable = false,
): RunnerOption[] {
  const usable = devices.filter((d) => d.verified);
  const options = [...usable]
    .sort((a, b) => Number(b.this_device) - Number(a.this_device))
    .map((d) => ({ value: d.id, label: deviceLabel(d) }));
  const current = runner.device_id;
  if (current && current !== SERVER_RUNNER && !options.some((o) => o.value === current)) {
    options.push({ value: current, label: runner.device_name ?? "Another computer" });
  }
  if (serverAvailable || runner.on_server) {
    options.push({ value: SERVER_RUNNER, label: "Cilica server" });
  }
  return options.length < 2 ? [] : options;
}

/** The runner "Runs on" starts on: the task's runner, or this computer for a task nobody claimed. */
export function initialRunner(devices: AccountDevice[], runner: TaskRunner | null): string | null {
  return runner?.device_id ?? devices.find((d) => d.this_device)?.id ?? null;
}

/** The hint under "Runs on": why only one runner runs it, where it moved and why, or what the server does. */
export function runnerHint(runner: TaskRunner | null, chosen: string | null = null): string {
  if (chosen === SERVER_RUNNER) {
    return "The server runs it while your computers are off. Its suggestions wait here for you to approve.";
  }
  if (runner?.moved_from) {
    return runner.here
      ? `Moved to this computer because ${runner.moved_from} was removed from your account.`
      : `Moved to ${runnerName(runner)} because ${runner.moved_from} was removed from your account.`;
  }
  return "Only that computer runs it on schedule, so its suggestions come once. Run now works on any computer.";
}

// ---------- The server ---------- //

/** How the server stands on one task, from the last `remote_tasks_info`. */
export function remoteState(
  info: RemoteTasksInfo | undefined,
  taskId: string,
): RemoteTaskInfo | null {
  return info?.tasks.find((t) => t.task_id === taskId) ?? null;
}

/** The task list's line for a task the server runs. */
export function serverLine(remote: RemoteTaskInfo | null): string {
  switch (remote?.state) {
    case "ready":
      return remote.next_run_at
        ? `Runs on the Cilica server · Next ${dayAndTime(remote.next_run_at)}`
        : "Runs on the Cilica server";
    case "waiting_for_computer":
      return "Runs on the Cilica server · Waiting for one of your computers to re-authorise it";
    case "paused":
      // Short, so the list never cuts it off; the notice says why in full
      return "Paused by your plan";
    default:
      return "Runs on the Cilica server · Paused until you turn server runs on again";
  }
}

/** Whether a server-run task needs the person's agreement before the server can run it again. */
export function needsApproval(remote: RemoteTaskInfo | null, runner: TaskRunner): boolean {
  return runner.on_server && (remote === null || remote.state === "needs_approval");
}

/** The task list's line while a server run is in progress, or `null` when none is. */
export function serverRunLine(remote: RemoteTaskInfo | null): string | null {
  switch (remote?.run) {
    case "queued":
      return "Queued on the server…";
    case "running":
      return "Running on the server…";
    default:
      return null;
  }
}

/** The agreement shown before the server is handed a key to the person's notes. */
export interface ServerConsentCopy {
  title: string;
  /** The opening sentence: what the server will be able to do. */
  lead: string;
  /** What it looks at: the words before the emphasised scope, the scope, the rest. */
  looks: { before: string; scope: string | null; after: string };
  /** When the runner's key changed since this computer first saw it. */
  warning: string | null;
  confirm: string;
}

/** The agreement shown before the server is handed a key: title, body and the button. */
export function serverConsent(
  taskName: string,
  scope: TaskScope,
  categories: readonly Category[],
  info: RemoteTasksInfo | undefined,
): ServerConsentCopy {
  const server = info?.server_name ?? "the Cilica server";
  const after = ", and nothing it reads is kept. What it suggests waits here for you.";
  const looks = (() => {
    switch (scope.type) {
      case "all_notes":
        return { before: "It looks at all of them", scope: null, after };
      case "category":
        return {
          before: "It only looks at ",
          scope: categories.find((c) => c.id === scope.category_id)?.name ?? "one category",
          after,
        };
      case "last_days":
        return {
          before:
            scope.days === 1
              ? "It only looks at notes from the last day"
              : `It only looks at notes from the last ${scope.days} days`,
          scope: null,
          after,
        };
    }
  })();
  return {
    title: `Run ${taskName || "this task"} on ${server}?`,
    lead: "The server will be able to read your notes while this task runs.",
    looks,
    warning: info?.runner_changed
      ? "The server's task runner has a new key since this computer last handed it a task. Only go on if whoever runs the server says they changed it."
      : null,
    confirm: info?.runner_changed ? "Allow the new key and run" : "Run on the server",
  };
}
