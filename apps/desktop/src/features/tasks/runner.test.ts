import { describe, expect, it } from "vitest";
import type { AccountDevice, TaskRunner } from "@/ipc/types";
import { initialRunner, runnerHint, runnerOptions, runsElsewhere } from "./runner";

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
