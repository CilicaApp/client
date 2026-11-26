import { describe, expect, it } from "vitest";
import type { AccountDevice, Category, RemoteTasksInfo, TaskRunner } from "@/ipc/types";
import {
  initialRunner,
  needsApproval,
  remoteState,
  runnerHint,
  runnerOptions,
  runsElsewhere,
  SERVER_RUNNER,
  serverConsent,
  serverLine,
  serverRunLine,
} from "./runner";

const device = (id: string, name: string, this_device = false, verified = true): AccountDevice => ({
  id,
  name,
  platform: "macos",
  added_at: "2026-11-01T00:00:00Z",
  last_seen_at: "2026-11-26T00:00:00Z",
  this_device,
  verified,
});

const runner = (over: Partial<TaskRunner> = {}): TaskRunner => ({
  device_id: null,
  device_name: null,
  here: true,
  on_server: false,
  moved_from: null,
  ...over,
});

const devices = [
  device("b", "Studio iMac"),
  device("a", "Neo's MacBook", true),
  device("x", "Unknown", false, false),
];

describe("where a task runs", () => {
  it("names another computer in the list, and nothing when it runs here", () => {
    expect(runsElsewhere(runner())).toBeNull();
    expect(runsElsewhere(runner({ device_id: "b", device_name: "Studio iMac", here: false }))).toBe(
      "Runs on Studio iMac",
    );
    expect(runsElsewhere(runner({ device_id: "b", here: false }))).toBe("Runs on another computer");
  });

  it("offers this computer first and only verified devices", () => {
    expect(runnerOptions(devices, runner())).toEqual([
      { value: "a", label: "This computer" },
      { value: "b", label: "Studio iMac" },
    ]);
    expect(runnerOptions([device("a", "Neo's MacBook", true)], runner())).toEqual([]);
  });

  it("keeps a runner the list doesn't have as a choice", () => {
    const options = runnerOptions(
      devices,
      runner({ device_id: "c", device_name: "Work laptop", here: false }),
    );
    expect(options.at(-1)).toEqual({ value: "c", label: "Work laptop" });
  });

  it("starts on the task's runner, or this computer", () => {
    expect(initialRunner(devices, null)).toBe("a");
    expect(initialRunner(devices, runner())).toBe("a");
    expect(initialRunner(devices, runner({ device_id: "b" }))).toBe("b");
  });

  it("says where a task moved when its computer was removed", () => {
    expect(runnerHint(runner({ device_id: "a", here: true, moved_from: "Studio iMac" }))).toBe(
      "Moved to this computer because Studio iMac was removed from your account.",
    );
    expect(
      runnerHint(
        runner({
          device_id: "c",
          device_name: "Work laptop",
          here: false,
          moved_from: "Studio iMac",
        }),
      ),
    ).toBe("Moved to Work laptop because Studio iMac was removed from your account.");
  });
});

const onServer = runner({
  device_id: SERVER_RUNNER,
  device_name: "Cilica server",
  here: false,
  on_server: true,
});

const info = (over: Partial<RemoteTasksInfo> = {}): RemoteTasksInfo => ({
  available: true,
  server_name: "Cilica Cloud",
  runner_changed: false,
  limit: null,
  tasks: [{ task_id: "t1", state: "ready", next_run_at: "2026-11-27T09:02:00Z", run: null }],
  ...over,
});

const work: Category = { id: "cat_work", name: "Work" } as Category;

describe("running a task on the server", () => {
  it("offers the server beside the computers, and on its own when it's the only other choice", () => {
    expect(runnerOptions(devices, runner(), true).at(-1)).toEqual({
      value: SERVER_RUNNER,
      label: "Cilica server",
    });
    expect(runnerOptions([device("a", "Neo's MacBook", true)], runner(), true)).toEqual([
      { value: "a", label: "This computer" },
      { value: SERVER_RUNNER, label: "Cilica server" },
    ]);
    expect(runnerOptions([device("a", "Neo's MacBook", true)], runner(), false)).toEqual([]);
    // A task the server runs keeps it as a choice even when the server stopped offering it
    expect(runnerOptions(devices, onServer, false).map((o) => o.value)).toContain(SERVER_RUNNER);
  });

  it("names the server in the list, with where it stands", () => {
    expect(runsElsewhere(onServer)).toBe("Runs on the Cilica server");
    expect(serverLine(remoteState(info(), "t1"))).toMatch(/^Runs on the Cilica server · Next /);
    expect(
      serverLine({ task_id: "t1", state: "waiting_for_computer", next_run_at: null, run: null }),
    ).toContain("Waiting for one of your computers to re-authorise it");
    expect(serverLine(null)).toContain("Paused until you turn server runs on again");
    expect(needsApproval(remoteState(info(), "t1"), onServer)).toBe(false);
    expect(needsApproval(null, onServer)).toBe(true);
    expect(needsApproval(null, runner())).toBe(false);
  });

  it("asks plainly before the server can read the notes, naming the scope", () => {
    const copy = serverConsent(
      "Work digest",
      { type: "category", category_id: "cat_work" },
      [work],
      info(),
    );
    expect(copy.title).toBe("Run Work digest on Cilica Cloud?");
    expect(copy.lead).toBe("The server will be able to read your notes while this task runs.");
    expect(`${copy.looks.before}${copy.looks.scope}${copy.looks.after}`).toBe(
      "It only looks at Work, and nothing it reads is kept. What it suggests waits here for you.",
    );
    expect(copy.warning).toBeNull();
    expect(copy.confirm).toBe("Run on the server");
    const all = serverConsent("Review", { type: "all_notes" }, [], info());
    expect(all.looks.before).toBe("It looks at all of them");
    const recent = serverConsent("Review", { type: "last_days", days: 7 }, [], info());
    expect(recent.looks.before).toBe("It only looks at notes from the last 7 days");
  });

  it("warns, and asks for an explicit OK, when the server's runner key changed", () => {
    const copy = serverConsent("Review", { type: "all_notes" }, [], info({ runner_changed: true }));
    expect(copy.warning).toContain("has a new key");
    expect(copy.confirm).toBe("Allow the new key and run");
  });

  it("tells what the server does under Runs on", () => {
    expect(runnerHint(onServer, SERVER_RUNNER)).toBe(
      "The server runs it while your computers are off. Its suggestions wait here for you to approve.",
    );
  });

  it("says a task is paused by the plan, without asking to turn it on again", () => {
    const paused = { task_id: "t1", state: "paused" as const, next_run_at: null, run: null };
    expect(serverLine(paused)).toBe("Paused by your plan");
    expect(needsApproval(paused, onServer)).toBe(false);
  });

  it("shows a server run while it's queued or running", () => {
    const base = { task_id: "t1", state: "ready" as const, next_run_at: null };
    expect(serverRunLine({ ...base, run: "queued" })).toBe("Queued on the server…");
    expect(serverRunLine({ ...base, run: "running" })).toBe("Running on the server…");
    expect(serverRunLine({ ...base, run: null })).toBeNull();
    expect(serverRunLine(null)).toBeNull();
  });
});
