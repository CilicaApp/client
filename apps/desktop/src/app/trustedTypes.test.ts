import { describe, expect, it } from "vitest";
import { sameOriginScriptUrl, sanitizeHtml } from "./trustedTypes";

describe("the web editor's Trusted Types policy", () => {
  it("removes anything that could run code, and keeps the content", () => {
    const pasted =
      '<p>Hello <b>there</b><img src="x" onerror="window.pwned = 1"><script>window.pwned = 2</script>' +
      '<a href="javascript:alert(1)">link</a><mark>kept</mark></p>';
    const clean = sanitizeHtml(pasted);
    expect(clean).toContain("Hello <b>there</b>");
    expect(clean).toContain("<mark>kept</mark>");
    expect(clean).not.toMatch(/onerror|<script|javascript:/i);
  });

  it("keeps what the editor relies on: data attributes, styles, data: images", () => {
    const clean = sanitizeHtml(
      '<ul data-type="taskList"><li data-checked="true" style="color: red">Done</li></ul><img src="data:image/png;base64,AAAA">',
    );
    expect(clean).toContain('data-type="taskList"');
    expect(clean).toContain('data-checked="true"');
    expect(clean).toContain("data:image/png;base64,AAAA");
  });

  it("loads scripts from this origin only", () => {
    expect(sameOriginScriptUrl("/app/assets/index.js", "https://notes.example")).toBe(
      "/app/assets/index.js",
    );
    expect(sameOriginScriptUrl("https://evil.example/x.js", "https://notes.example")).toBeNull();
    expect(sameOriginScriptUrl("//evil.example/x.js", "https://notes.example")).toBeNull();
  });
});
