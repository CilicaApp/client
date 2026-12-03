/**
 * Sending, as motion: your words leave the composer as a bubble that flies up to its place at the
 * top of the thread, while the earlier turns slide up out of the way. Both ride `--spring-smooth`.
 * These are one-shot Web Animations on elements React owns but does not animate.
 */
import type { Flight } from "./store";

type Spring = "snappy" | "smooth";

function springTiming(spring: Spring): KeyframeAnimationOptions {
  const style = getComputedStyle(document.documentElement);
  return {
    duration: Number.parseFloat(style.getPropertyValue(`--spring-${spring}-dur`)) || 380,
    easing: style.getPropertyValue(`--spring-${spring}`).trim() || "ease-out",
  };
}

/** Slide `el` back from `dy` pixels lower to where it now is (the thread after it scrolled). */
export function settleFrom(el: HTMLElement, dy: number) {
  if (Math.abs(dy) < 1) return;
  el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], springTiming("smooth"));
}

/**
 * Fly a copy of `bubble` from where the words were typed to where the bubble now sits. The copy
 * is fixed to the window (so the thread's scroll area cannot clip it) and the real bubble stays
 * hidden until it lands.
 */
export function flyBubble(bubble: HTMLElement, from: Flight) {
  const to = bubble.getBoundingClientRect();
  const copy = bubble.cloneNode(true) as HTMLElement;
  copy.classList.add("nt-bubble-flight");
  copy.setAttribute("aria-hidden", "true");
  Object.assign(copy.style, {
    left: `${to.left}px`,
    top: `${to.top}px`,
    width: `${to.width}px`,
  });
  document.body.append(copy);
  bubble.style.visibility = "hidden";
  const fill = getComputedStyle(bubble).backgroundColor;
  const done = () => {
    copy.remove();
    bubble.style.visibility = "";
  };
  const animation = copy.animate(
    [
      {
        transform: `translate(${from.left === null ? 0 : from.left - to.left}px, ${from.top - to.top}px)`,
        backgroundColor: "transparent",
      },
      { transform: "none", backgroundColor: fill },
    ],
    springTiming("smooth"),
  );
  animation.finished.then(done, done);
}
