import { describe, expect, it } from "vitest";
import { toBase64Url } from "./bytes";
import { parseFragment } from "./handoff";

const relay = "01a2184c-9ef8-7450-8702-0b6ce315fd5f";
const secret = toBase64Url(new Uint8Array(32).fill(7));

describe("parseFragment", () => {
  it("reads an unlock or add link", () => {
    expect(parseFragment(`unlock=${relay}.${secret}`)).toEqual({
      mode: "unlock",
      relayId: relay,
      secret: new Uint8Array(32).fill(7),
    });
    expect(parseFragment(`add=${relay}.${secret}`)?.mode).toBe("add");
  });

  it("refuses anything else", () => {
    expect(parseFragment("")).toBeNull();
    expect(parseFragment(`share=${relay}.${secret}`)).toBeNull();
    expect(parseFragment(`unlock=${relay}`)).toBeNull();
    expect(parseFragment(`unlock=not-a-relay.${secret}`)).toBeNull();
    expect(parseFragment(`unlock=${relay}.${secret.slice(1)}`)).toBeNull();
    expect(parseFragment(`unlock=${relay}.${secret}&next=evil`)).toBeNull();
  });
});
