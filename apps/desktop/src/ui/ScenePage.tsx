/**
 * A browser page before the app opens (the web editor's gate, a shared link, the passkey page),
 * set in the setup scene. Every page is one of five kinds, and the kind sets how much is on it:
 *
 * - `wait`: something is loading. A large pixel loader and one line, nothing to read.
 * - `ask`: the person chooses or does something. The full column of setup steps, left-aligned.
 * - `done`: it worked. A pixel illustration, a short heading and a line, centred.
 * - `stop`: nothing broke, but this can't go on (a link turned off). Centred, always with a way out.
 * - `fault`: something failed. Centred: what happened, why, what to do, and the details for support.
 *
 * Stop and fault pages quiet the scene (a low sun, the art dimmed), so the mood changes before
 * anyone reads a word. Every page names its state in the tab title and ends with a foot that says
 * where it is: Cilica and this server's address. There is no title band: a browser has no window to
 * drag. docs/design-system/components/SetupWindow covers the look.
 */
import { Copy } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Button } from "./Button";
import { PixelArt, type PixelArtName } from "./PixelArt";
import { SceneArt } from "./SceneArt";
import { SetupFrame, SetupSteps } from "./Setup";

/** What a browser page is for; see the module comment. */
export type PageKind = "wait" | "ask" | "done" | "stop" | "fault";

/** Whether a kind quiets the scene. */
function isQuiet(kind: PageKind): boolean {
  return kind === "stop" || kind === "fault";
}

// ───────── Frame ─────────

/**
 * The page: the scene, the content for its kind, and the foot. `title` names the state in the tab
 * ("Unlock your notes · Cilica"); `footEnd` adds to the foot (Sign out).
 */
export function ScenePage({
  kind,
  title,
  footEnd,
  children,
}: {
  kind: PageKind;
  title: string;
  footEnd?: ReactNode;
  children: ReactNode;
}) {
  // The art rises in once the first frame is on screen
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 30);
    return () => clearTimeout(timer);
  }, []);

  // The tab says which state the page is in
  useEffect(() => {
    document.title = `${title} · Cilica`;
  }, [title]);

  return (
    <SetupFrame
      phase="steps"
      kind={kind}
      ready={ready}
      art={<SceneArt sun={isQuiet(kind) ? 0.3 : 1} />}
      band={null}
    >
      {kind === "ask" ? (
        <SetupSteps centred>{children}</SetupSteps>
      ) : (
        <main className="nt-scene-centre">{children}</main>
      )}
      <footer className="nt-scene-foot">
        <span className="nt-scene-foot-mark">Cilica</span>
        <span aria-hidden>·</span>
        <span>{location.host}</span>
        {footEnd && (
          <>
            <span aria-hidden>·</span>
            {footEnd}
          </>
        )}
      </footer>
    </SetupFrame>
  );
}

// ───────── Content by kind ─────────

/** A wait page's content: a large loader, what's happening, and an optional second line. */
export function SceneWait({
  loader,
  title,
  line,
}: {
  loader: ReactNode;
  title: string;
  line?: string;
}) {
  return (
    <section className="nt-scene-wait" role="status" aria-live="polite">
      {loader}
      <p className="nt-scene-wait-title">{title}</p>
      {line && <p className="nt-scene-wait-line">{line}</p>}
    </section>
  );
}

/**
 * A done, stop or fault page's content, or a single-action ask: an illustration, a heading that
 * says what happened, a line that says why, anything the person needs to see before acting
 * (`body`), the way forward, and for faults the details.
 */
export function SceneMessage({
  art,
  title,
  children,
  body,
  actions,
  details,
}: {
  art: PixelArtName;
  title: string;
  children?: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
  details?: ReactNode;
}) {
  const id = useId();
  return (
    <section className="nt-scene-message" aria-labelledby={id}>
      <PixelArt name={art} />
      <h1 id={id} className="nt-scene-title">
        {title}
      </h1>
      {children && <p className="nt-scene-line">{children}</p>}
      {body}
      {actions && <div className="nt-scene-actions">{actions}</div>}
      {details}
    </section>
  );
}

/** Where an ask page is in a flow of a few pages ("Unlock this browser · 1 of 2"). */
export function SceneTrack({ label, step, of }: { label: string; step: number; of: number }) {
  return (
    <p className="nt-scene-track">
      <span className="nt-scene-track-bars" aria-hidden>
        {Array.from({ length: of }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the bars are positions, never reordered
          <i key={i} data-on={i < step || undefined} />
        ))}
      </span>
      <span>
        {label} · {step} of {of}
      </span>
    </p>
  );
}

// ───────── Details for support ─────────

/**
 * What a fault page shows under Details: what failed, when, and where. Never content, keys or
 * tokens: only a code, the time and this server's address.
 */
export function faultDetails(code?: string): [string, string][] {
  const time = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date());
  return [
    ...(code ? ([["Error", code]] as [string, string][]) : []),
    ["Time", time],
    ["Address", location.host],
  ];
}

/** A collapsed list of facts for support, with Copy details. */
export function SceneDetails({ rows }: { rows: readonly [string, string][] }) {
  const [copied, setCopied] = useState(false);
  const text = rows.map(([label, value]) => `${label}: ${value}`).join("\n");
  return (
    <details className="nt-scene-details">
      <summary>Details</summary>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <Button
        variant="ghost"
        size="sm"
        icon={Copy}
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        {copied ? "Copied" : "Copy details"}
      </Button>
    </details>
  );
}
