import { describe, expect, it } from "vitest";
import type { AccountDevice, BackendEvent } from "@/ipc/types";
import { createState } from "./seed";
import { tasksCommands } from "./tasks";

const devices: AccountDevice[] = [
  {
    id: "device_this",
    name: "Neo's MacBook Pro",
    platform: "macos",
    added_at: "2026-11-01T00:00:00Z",
    last_seen_at: "2026-11-26T00:00:00Z",
    this_device: true,
    verified: true,
  },
];

/** The tasks mock, signed in to a server that runs tasks while `offered()` says so. */
function setUp(offered: () => boolean = () => true) {
  const events: BackendEvent[] = [];
  const commands = tasksCommands(
    { state: createState("demo"), emit: (e) => events.push(e) },
    () => devices,
    () => (offered() ? "Cilica Cloud" : null),
  );
  return commands;
}

describe("tasks the server runs, in the preview", () => {
  it("runs a task on the server once agreed, on no computer, and says where it stands", () => {
    const tasks = setUp();
    expect(tasks.remoteTasksInfo()).toMatchObject({ available: true, server_name: "Cilica Cloud" });
    const task = tasks.runTaskOnServer("task_notes_review", false);
    expect(task.runner).toMatchObject({ on_server: true, here: false, device_id: "cilica-server" });
    expect(task.next_run_at).toBeNull();
    expect(tasks.remoteTasksInfo().tasks).toEqual([
      expect.objectContaining({ task_id: "task_notes_review", state: "ready" }),
    ]);
  });

  it("takes the key back when the task is turned off, given a new scope or moved", () => {
    const tasks = setUp();
    const task = tasks.runTaskOnServer("task_notes_review", false);
    const draft = {
      name: task.name,
      prompt: task.prompt,
      scope: task.scope,
      schedule: task.schedule,
      enabled: false,
    };
    tasks.updateTask(task.id, draft);
    expect(tasks.remoteTasksInfo().tasks[0]?.state).toBe("needs_approval");

    // On again it needs the person's OK again; a new scope does too
    tasks.updateTask(task.id, { ...draft, enabled: true });
    tasks.runTaskOnServer(task.id, false);
    tasks.updateTask(task.id, { ...draft, enabled: true, scope: { type: "last_days", days: 7 } });
    expect(tasks.remoteTasksInfo().tasks[0]?.state).toBe("needs_approval");

    // Moving it to a computer leaves nothing on the server
    tasks.setTaskRunner(task.id, "device_this");
    expect(tasks.remoteTasksInfo().tasks).toEqual([]);
  });

  it("refuses without a server that runs tasks, or for a task that's off", () => {
    expect(() => setUp(() => false).runTaskOnServer("task_notes_review", false)).toThrow(
      /doesn't run scheduled tasks/,
    );
    const tasks = setUp();
    const task = tasks.listTasks().find((t) => t.id === "task_notes_review");
    if (!task) throw new Error("the seed has Notes review");
    tasks.updateTask(task.id, {
      name: task.name,
      prompt: task.prompt,
      scope: task.scope,
      schedule: task.schedule,
      enabled: false,
    });
    expect(() => tasks.runTaskOnServer(task.id, false)).toThrow(/Turn the task on first/);
  });
});
