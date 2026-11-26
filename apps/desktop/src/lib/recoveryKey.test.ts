import { describe, expect, it } from "vitest";
import {
  matchesLastGroup,
  normaliseRecoveryKey,
  recoveryKeyGroups,
  recoveryKeyShape,
} from "./recoveryKey";

const CODE = "7K3M-Q9WD-2HXR-T4FB-8NCZ-V5PJ-6GYS-1EA0-KRD3-M8QW-Z2TB-H7XN-4CVP-9F6J";

describe("recovery keys", () => {
  it("reads typed keys the way the backend does", () => {
    expect(normaliseRecoveryKey(" 7k3m q9wd-2hxr ")).toBe("7K3MQ9WD2HXR");
    expect(normaliseRecoveryKey("ilo")).toBe("110");
  });

  it("splits a key into its fourteen groups", () => {
    const groups = recoveryKeyGroups(CODE);
    expect(groups).toHaveLength(14);
    expect(groups[0]).toBe("7K3M");
    expect(groups[13]).toBe("9F6J");
  });

  it("says what is wrong with a typed key before it is sent", () => {
    expect(recoveryKeyShape(CODE)).toEqual({ kind: "complete" });
    expect(recoveryKeyShape(CODE.toLowerCase().replaceAll("-", " "))).toEqual({ kind: "complete" });
    expect(recoveryKeyShape("7K3M-Q9WD")).toEqual({ kind: "short", missing: 48 });
    expect(recoveryKeyShape(`${CODE}-AAAA`)).toEqual({ kind: "long" });
    expect(recoveryKeyShape("7K3U")).toEqual({ kind: "stray", character: "U" });
  });

  it("checks the last group loosely", () => {
    expect(matchesLastGroup(CODE, "9f6j")).toBe(true);
    expect(matchesLastGroup(CODE, " 9F6J ")).toBe(true);
    expect(matchesLastGroup(CODE, "9F6")).toBe(false);
    expect(matchesLastGroup(CODE, "H7XN")).toBe(false);
    expect(matchesLastGroup("", "")).toBe(false);
  });
});
