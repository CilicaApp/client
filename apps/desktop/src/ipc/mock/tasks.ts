/**
 * Scheduled tasks and their runs. A run finishes about 2 seconds after `runTaskNow`. Each task
 * names the computer that runs it; while encryption is on, the account's devices come from the
 * encryption mock, and a task whose computer was removed moves to this one. Signed in to Cilica
 * Cloud with encryption on, a task can run on the server instead: `runTaskOnServer` hands it a
 * key, and turning the task off, changing its scope, deleting it or moving it to a computer
 * takes the key back. `?runner=changed` makes the server's runner key look changed.
 */
import type {
  AccountDevice,
  RemoteTasksInfo,
  Task,
  TaskDraft,
  TaskRun,
  TaskRunDetail,
  TaskSchedule,
} from "@/ipc/types";
import { seedTaskProposals } from "./seed";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { appError, flag, iso, newId, notFound } from "./util";

const RUN_MS = 2000;

/** The runner id the backend gives the server. */
const SERVER_RUNNER = "cilica-server";

/** The next wall-clock time a schedule fires, after `from`. */
export function nextRunAt(schedule: TaskSchedule, from: number = Date.now()): string {
  const at = new Date(from);
  at.setSeconds(0, 0);
  at.setHours(schedule.hour, schedule.minute);
  switch (schedule.type) {
    case "daily":
      if (at.getTime() <= from) at.setDate(at.getDate() + 1);
      break;
    case "weekly": {
      // 0 = Monday … 6 = Sunday; JS getDay() has 0 = Sunday.
      const today = (at.getDay() + 6) % 7;
      let days = (schedule.weekday - today + 7) % 7;
      if (days === 0 && at.getTime() <= from) days = 7;
      at.setDate(at.getDate() + days);
      break;
    }
    case "every_n_days":
      at.setDate(at.getDate() + Math.max(1, schedule.days));
      break;
  }
  return iso(at.getTime());
}

export function tasksCommands(
  { state, emit }: MockContext,
  /** The account's devices, empty while this computer doesn't sync. */
  devices: () => AccountDevice[],
  /** The signed-in server's name when it can run this account's tasks, otherwise `null`. */
  server: () => string | null = () => null,
) {
  const timers = new Timers();
  /** Tasks the server holds a key for. */
  const keys = new Set<string>();
  /** Server runs in progress, by task. */
  const serverRuns = new Map<string, "queued" | "running">();
  /** `?serverRuns=paused`: the plan no longer includes server runs. */
  const paused = () => flag("serverRuns") === "paused";
  const thisDevice = () => devices().find((d) => d.this_device) ?? null;

  const requireTask = (taskId: string): Task => {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) throw notFound("task");
    return task;
  };

  const validate = (draft: TaskDraft) => {
    if (!draft.name.trim()) throw appError("invalid", "Give the task a name.");
    if (!draft.prompt.trim()) throw appError("invalid", "Tell Cilica what the task should do.");
    if (draft.scope.type === "category" && !state.categories.has(draft.scope.category_id)) {
      throw appError("not_found", "That category no longer exists. Pick another scope.");
    }
  };

  /** Where a task runs, as this computer sees it; a removed runner's task moves here. */
  const settleRunner = (task: Task) => {
    const here = thisDevice();
    const runner = task.runner;
    if (runner.device_id === SERVER_RUNNER) {
      task.runner = { ...runner, here: false, on_server: true };
      return;
    }
    if (!here) {
      task.runner = { ...runner, here: true };
      return;
    }
    if (runner.device_id === null) {
      task.runner = { ...runner, device_id: here.id, device_name: here.name };
    } else if (!devices().some((d) => d.id === runner.device_id)) {
      task.runner = {
        device_id: here.id,
        device_name: here.name,
        here: true,
        on_server: false,
        moved_from: runner.device_name ?? "another computer",
      };
    }
    task.runner = { ...task.runner, here: task.runner.device_id === here.id };
  };

  /** A task as the UI sees it: with its last run and pending proposal count. */
  const view = (task: Task): Task => {
    settleRunner(task);
    const runs = state.taskRuns
      .filter((r) => r.task_id === task.id)
      .sort((a, b) => b.started_at.localeCompare(a.started_at));
    const runIds = new Set(runs.map((r) => r.id));
    return {
      ...task,
      next_run_at: task.runner.here ? task.next_run_at : null,
      last_run: runs[0] ?? null,
      pending_count: state.proposals.filter(
        (p) => p.status === "pending" && p.task_run_id !== null && runIds.has(p.task_run_id),
      ).length,
    };
  };

  /** Run now for a task the server runs: queued, running, then collected like any run. */
  const runOnServerNow = (task: Task): TaskRun => {
    if (paused()) {
      throw appError(
        "unavailable",
        "Your plan doesn't include server runs any more, so this task is paused. Run it on this computer, or upgrade your plan.",
      );
    }
    if (!keys.has(task.id)) {
      throw appError(
        "conflict",
        "The server can't run this task until it has a new key. Turn on server runs again in the task's settings.",
      );
    }
    if (serverRuns.has(task.id)) {
      throw appError(
        "conflict",
        "This task is already running on the server. Its report arrives when it finishes.",
      );
    }
    const run: TaskRun = {
      id: newId("run"),
      task_id: task.id,
      started_at: iso(),
      finished_at: null,
      status: "running",
      summary: "",
      error: null,
      on_server: true,
    };
    serverRuns.set(task.id, "queued");
    timers.later(RUN_MS / 2, () => serverRuns.set(task.id, "running"));
    timers.later(RUN_MS * 2, () => {
      serverRuns.delete(task.id);
      const done: TaskRun = {
        ...run,
        status: "succeeded",
        finished_at: iso(),
        summary: "Found 2 notes that cover the same topic and 1 note that looks stale.",
      };
      state.taskRuns.push(done);
      state.proposals.unshift(...seedTaskProposals(done, Date.now(), state));
      emit({ type: "task_run_finished", run: { ...done } });
      emit({ type: "data_changed", scopes: ["tasks", "proposals"], note_id: null });
      emit({
        type: "toast",
        toast: {
          kind: "action",
          title: `${task.name} found 2 suggestions`,
          description: "It ran on the Cilica server.",
          action_label: "Open report",
          action: { type: "open_task_run", task_run_id: done.id },
        },
      });
    });
    return run;
  };

  return {
    listTasks(): Task[] {
      return state.tasks.map(view);
    },

    createTask(draft: TaskDraft): Task {
      validate(draft);
      const task: Task = {
        id: newId("task"),
        name: draft.name.trim(),
        prompt: draft.prompt.trim(),
        scope: draft.scope,
        schedule: draft.schedule,
        next_run_at: draft.enabled ? nextRunAt(draft.schedule) : null,
        enabled: draft.enabled,
        is_default: false,
        last_run: null,
        pending_count: 0,
        runner: {
          device_id: thisDevice()?.id ?? null,
          device_name: thisDevice()?.name ?? null,
          here: true,
          on_server: false,
          moved_from: null,
        },
      };
      state.tasks.push(task);
      return view(task);
    },

    updateTask(taskId: string, draft: TaskDraft): Task {
      const task = requireTask(taskId);
      validate(draft);
      if (!draft.enabled || JSON.stringify(draft.scope) !== JSON.stringify(task.scope)) {
        keys.delete(taskId);
      }
      Object.assign(task, {
        name: draft.name.trim(),
        prompt: draft.prompt.trim(),
        scope: draft.scope,
        schedule: draft.schedule,
        enabled: draft.enabled,
        next_run_at: draft.enabled ? nextRunAt(draft.schedule) : null,
      });
      return view(task);
    },

    setTaskRunner(taskId: string, deviceId: string): Task {
      const task = requireTask(taskId);
      const device = devices().find((d) => d.id === deviceId && d.verified);
      if (!device) {
        throw appError(
          "not_found",
          "That computer isn't on your account any more. Pick another one.",
        );
      }
      task.runner = {
        device_id: device.id,
        device_name: device.name,
        here: device.this_device,
        on_server: false,
        moved_from: null,
      };
      keys.delete(taskId);
      task.next_run_at = task.enabled ? nextRunAt(task.schedule) : null;
      return view(task);
    },

    remoteTasksInfo(): RemoteTasksInfo {
      const name = server();
      return {
        available: name !== null,
        server_name: name,
        runner_changed: name !== null && flag("runner") === "changed",
        limit: null,
        tasks: state.tasks
          .filter((t) => t.runner.device_id === SERVER_RUNNER)
          .map((t) => ({
            task_id: t.id,
            state: !keys.has(t.id) ? "needs_approval" : paused() ? "paused" : "ready",
            next_run_at: keys.has(t.id) && !paused() ? nextRunAt(t.schedule) : null,
            run: serverRuns.get(t.id) ?? null,
          })),
      };
    },

    runTaskOnServer(taskId: string, allowNewRunner: boolean): Task {
      const task = requireTask(taskId);
      const name = server();
      if (!name) {
        throw appError(
          "unavailable",
          "This server doesn't run scheduled tasks for your account. Choose a computer to run this task instead.",
        );
      }
      if (!task.enabled) {
        throw appError(
          "invalid",
          "Turn the task on first, then choose the Cilica server to run it.",
        );
      }
      if (flag("runner") === "changed" && !allowNewRunner) {
        throw appError(
          "conflict",
          `The task runner on ${name} has a new key, so Cilica didn't hand it this task. Check with whoever runs the server, then allow the new key in the task's settings.`,
        );
      }
      keys.add(taskId);
      task.runner = {
        device_id: SERVER_RUNNER,
        device_name: "Cilica server",
        here: false,
        on_server: true,
        moved_from: null,
      };
      task.next_run_at = null;
      return view(task);
    },

    deleteTask(taskId: string): null {
      const task = requireTask(taskId);
      if (task.is_default) {
        throw appError("invalid", "Notes review is built in. Turn it off instead of deleting it.");
      }
      state.tasks = state.tasks.filter((t) => t.id !== taskId);
      keys.delete(taskId);
      return null;
    },

    runTaskNow(taskId: string): TaskRun {
      const task = requireTask(taskId);
      if (task.runner.device_id === SERVER_RUNNER) return runOnServerNow(task);
      if (state.recording.phase !== "idle") {
        throw appError(
          "unavailable",
          "Scheduled tasks don't run while Cilica is recording. Try again after the meeting.",
        );
      }
      const run: TaskRun = {
        id: newId("run"),
        task_id: task.id,
        started_at: iso(),
        finished_at: null,
        status: "running",
        summary: "",
        error: null,
        on_server: false,
      };
      state.taskRuns.push(run);
      timers.later(RUN_MS, () => {
        run.status = "succeeded";
        run.finished_at = iso();
        run.summary = "Found 2 notes that cover the same topic and 1 note that looks stale.";
        state.proposals.unshift(...seedTaskProposals(run, Date.now(), state));
        task.next_run_at = task.enabled ? nextRunAt(task.schedule) : null;
        emit({ type: "task_run_finished", run: { ...run } });
        emit({ type: "data_changed", scopes: ["tasks", "proposals"], note_id: null });
        emit({
          type: "toast",
          toast: {
            kind: "action",
            title: `${task.name} finished`,
            description: "2 suggestions are waiting for you.",
            action_label: "Review",
            action: { type: "open_task_run", task_run_id: run.id },
          },
        });
      });
      return run;
    },

    listTaskRuns(taskId: string): TaskRun[] {
      requireTask(taskId);
      return state.taskRuns
        .filter((r) => r.task_id === taskId)
        .sort((a, b) => b.started_at.localeCompare(a.started_at));
    },

    getTaskRun(taskRunId: string): TaskRunDetail {
      const run = state.taskRuns.find((r) => r.id === taskRunId);
      if (!run) throw notFound("task run");
      return { run, proposals: state.proposals.filter((p) => p.task_run_id === run.id) };
    },

    dispose(): void {
      timers.clear();
    },
  };
}
