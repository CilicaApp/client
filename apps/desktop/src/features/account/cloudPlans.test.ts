import { describe, expect, it } from "vitest";
import { serverFeatures } from "./cloudPlans";

describe("what a server adds", () => {
  it("names the device in the backup line", () => {
    expect(serverFeatures("this PC").find((f) => f.title === "Encrypted backup")?.text).toContain(
      "this PC",
    );
  });
});
