/**
 * Settings › Transcription, above the engine choice: how much audio this computer has turned
 * into text, counting up when the page opens. "0 bytes sent anywhere" appears beside it only
 * while that is true: nothing was ever transcribed by a service, and the engine in use is the
 * one on this computer. Nothing is shown before the first recording.
 */
import { useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { isMac } from "@/app/platform";
import { KeptHere, SettingsGroup } from "@/ui";
import { useTranscriptionTotals } from "./hooks";
import { deviceWord, hasTranscribed } from "./model";

/** How long the count takes to reach its number. */
const COUNT_MS = 1100;

/** `target` counted up from zero with an ease-out, once per mount; at once under Reduce motion. */
function useCountUp(target: number): number {
  const reduced = useReducedMotion();
  const [value, setValue] = useState(reduced ? target : 0);
  useEffect(() => {
    if (reduced) {
      setValue(target);
      return;
    }
    const started = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const t = Math.min(1, (now - started) / COUNT_MS);
      setValue(Math.round(target * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, reduced]);
  return value;
}

function Counted({ minutes, nothingSent }: { minutes: number; nothingSent: boolean }) {
  const shown = useCountUp(minutes);
  return (
    <KeptHere
      hours={Math.floor(shown / 60)}
      minutes={shown % 60}
      caption={`of audio transcribed on ${deviceWord(isMac)}`}
      nothingSent={nothingSent ? "sent anywhere" : undefined}
    />
  );
}

export function KeptOnThisComputer() {
  const { data: totals } = useTranscriptionTotals();
  if (!totals || !hasTranscribed(totals)) return null;
  return (
    <SettingsGroup bare>
      <Counted minutes={totals.local_minutes} nothingSent={totals.nothing_sent} />
    </SettingsGroup>
  );
}
