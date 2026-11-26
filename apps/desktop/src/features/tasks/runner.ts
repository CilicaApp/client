/**
 * Where a scheduled task runs (spec › Scheduled tasks): tasks sync to every computer of the
 * account, and only the one named in `task.runner` runs it on schedule. These helpers word that
 * for the task list and pick the choices for the task's settings.
 */
import type { AccountDevice, TaskRunner } from "@/ipc/types";

/** One choice in "Runs on". */
export interface RunnerOption {
  value: string;
  label: string;
}

/** A device as "Runs on" names it: this one is "This computer". */
function deviceLabel(device: AccountDevice): string {
  return device.this_device ? "This computer" : device.name;
}

/** The runner's name, for people: this computer, the name it was chosen with, or a plain fallback. */
export function runnerName(runner: TaskRunner): string {
  if (runner.here) return "this computer";
  return runner.device_name ?? "another computer";
}

/** The task list's line for a task another computer runs, or `null` when it runs here. */
export function runsElsewhere(runner: TaskRunner): string | null {
  return runner.here ? null : `Runs on ${runnerName(runner)}`;
}

/**
 * The account's current, verified devices to choose from, this computer first. A runner the list
 * doesn't have (offline, or not listed yet) stays as a choice so the select shows it. Empty when
 * there is nothing to choose (this computer alone, or not syncing).
 */
export function runnerOptions(devices: AccountDevice[], runner: TaskRunner): RunnerOption[] {
  const usable = devices.filter((d) => d.verified);
  if (usable.length < 2) return [];
  const options = [...usable]
    .sort((a, b) => Number(b.this_device) - Number(a.this_device))
    .map((d) => ({ value: d.id, label: deviceLabel(d) }));
  const current = runner.device_id;
  if (current && !options.some((o) => o.value === current)) {
    options.push({ value: current, label: runner.device_name ?? "Another computer" });
  }
  return options;
}

/** The device "Runs on" starts on: the task's runner, or this computer for a task nobody claimed. */
export function initialRunner(devices: AccountDevice[], runner: TaskRunner | null): string | null {
  return runner?.device_id ?? devices.find((d) => d.this_device)?.id ?? null;
}

/** The hint under "Runs on": why only one computer runs it, or where it moved and why. */
export function runnerHint(runner: TaskRunner | null): string {
  if (runner?.moved_from) {
    return runner.here
      ? `Moved to this computer because ${runner.moved_from} was removed from your account.`
      : `Moved to ${runnerName(runner)} because ${runner.moved_from} was removed from your account.`;
  }
  return "Only that computer runs it on schedule, so its suggestions come once. Run now works on any computer.";
}
