/**
 * Trusted Types for the web editor. Its page requires them for every script sink
 * (`require-trusted-types-for 'script'`), so a string reaches `innerHTML`, a `<script>` source or
 * `eval` only through a policy. The server's CSP allows two: `default`, installed here, and
 * `dompurify`, which DOMPurify makes for itself.
 *
 * The default policy sanitises every HTML string with DOMPurify (scripts, event handlers and
 * `javascript:` links removed), so what libraries parse as HTML (a paste into the editor, a
 * search excerpt) can't run code. Script URLs are allowed only from this origin, and strings
 * never become script.
 */
import DOMPurify from "dompurify";

/** The parts of the Trusted Types API used here (TypeScript's DOM types don't have it yet). */
interface TrustedTypePolicyOptions {
  createHTML?: (input: string) => string;
  createScriptURL?: (input: string) => string | null;
}
interface TrustedTypePolicyFactory {
  createPolicy(name: string, options: TrustedTypePolicyOptions): unknown;
}

/** HTML with anything that could run code removed. */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, { RETURN_TRUSTED_TYPE: false }) as unknown as string;
}

/** `url` when it loads a script from `origin`, otherwise `null` (the sink is refused). */
export function sameOriginScriptUrl(url: string, origin: string = location.origin): string | null {
  try {
    return new URL(url, origin).origin === origin ? url : null;
  } catch {
    return null;
  }
}

/** Installs the default policy, once, where the browser supports Trusted Types. */
export function installTrustedTypes(): void {
  const factory = (globalThis as { trustedTypes?: TrustedTypePolicyFactory }).trustedTypes;
  if (!factory) return;
  factory.createPolicy("default", {
    createHTML: sanitizeHtml,
    createScriptURL: (url) => sameOriginScriptUrl(url),
  });
}
