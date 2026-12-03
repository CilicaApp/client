import { describe, expect, it } from "vitest";
import readme from "../../../../../README.md?raw";
import { IMPORT_APP_COUNT, PROVIDERS } from "./providers";

describe("import catalogue", () => {
  it("counts every app but the generic files route", () => {
    expect(IMPORT_APP_COUNT).toBe(PROVIDERS.length - 1);
    expect(PROVIDERS.some((p) => p.id === "files")).toBe(true);
  });

  it("matches the number the README gives", () => {
    expect(readme).toContain(`Import from ${IMPORT_APP_COUNT} other apps`);
  });
});
