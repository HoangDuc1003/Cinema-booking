import { useCallback, useEffect, useRef, useState } from 'react';

const SPEED_PX_PER_SECOND = 36;
// After a swipe, wheel or arrow click the rail is the viewer's for a while.
const RESUME_AFTER_MS = 3_500;
// A dropped frame (tab switch, long task) must not turn into a jump.
const MAX_FRAME_MS = 64;

/**
 * Drifts a horizontal rail from right to left, forever.
 *
 * The loop is seamless because the caller renders its items twice once
 * `looping` is true: when the drift reaches the start of the second copy it
 * steps back by exactly one copy's width, which looks identical. Nothing is
 * duplicated while the items fit on screen, since there is nothing to scroll.
 *
 * It holds still while the pointer is over the rail, while a card has keyboard
 * focus, for a few seconds after the viewer scrolls it themselves (`pause` is
 * for the caller's own arrow buttons), and while the rail is off screen or the
 * tab is hidden.
 *
 * scrollLeft is driven from a float of our own: assigning sub-pixel steps
 * straight to scrollLeft rounds them away at slow speeds and the rail stalls.
 */
const useRailAutoScroll = (railRef, { enabled, itemCount }) => {
  const [looping, setLooping] = useState(false);
  const loopingRef = useRef(false);
  const pausedUntilRef = useRef(0);

  const pause = useCallback(() => {
    pausedUntilRef.current = performance.now() + RESUME_AFTER_MS;
  }, []);

  // Width of one copy of the items: the distance from the first card to the
  // first clone. Without clones it is the whole scrollable width.
  const periodOf = useCallback((rail) => {
    const first = rail.firstElementChild;
    const clone = rail.querySelector('[data-rail-clone]');
    if (loopingRef.current && first && clone) return clone.offsetLeft - first.offsetLeft;
    return rail.scrollWidth;
  }, []);

  // Clone only when one copy of the items overflows the rail.
  useEffect(() => {
    const rail = railRef.current;
    if (!enabled || !rail || itemCount < 2 || typeof ResizeObserver === 'undefined') {
      loopingRef.current = false;
      // Deferred like the observer's own callback, so this effect never sets
      // state synchronously during commit.
      const frame = requestAnimationFrame(() => setLooping(false));
      return () => cancelAnimationFrame(frame);
    }
    const measure = () => {
      const overflowing = periodOf(rail) > rail.clientWidth + 1;
      loopingRef.current = overflowing;
      setLooping(overflowing);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [enabled, itemCount, periodOf, railRef]);

  useEffect(() => {
    const rail = railRef.current;
    if (!enabled || !looping || !rail) return undefined;

    let inView = true;
    let hovered = false;
    let focused = false;
    let position = rail.scrollLeft;
    let last = performance.now();
    let frame = 0;

    const visibility = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; });
    visibility?.observe(rail);

    const onEnter = (event) => { if (event.pointerType === 'mouse') hovered = true; };
    const onLeave = (event) => { if (event.pointerType === 'mouse') hovered = false; };
    const onFocusIn = () => { focused = true; };
    const onFocusOut = (event) => { focused = rail.contains(event.relatedTarget); };
    const listeners = [
      ['pointerenter', onEnter],
      ['pointerleave', onLeave],
      ['pointerdown', pause],
      ['wheel', pause],
      ['touchstart', pause],
      ['focusin', onFocusIn],
      ['focusout', onFocusOut],
    ];
    for (const [type, handler] of listeners) rail.addEventListener(type, handler, { passive: true });

    const tick = (now) => {
      frame = requestAnimationFrame(tick);
      const elapsed = Math.min(now - last, MAX_FRAME_MS);
      last = now;
      if (!inView || hovered || focused || document.hidden || now < pausedUntilRef.current) {
        position = rail.scrollLeft;
        return;
      }
      // The viewer moved it (arrow buttons, drag): continue from where it is.
      if (Math.abs(rail.scrollLeft - position) > 2) position = rail.scrollLeft;
      const period = periodOf(rail);
      if (period <= 0) return;
      position += (SPEED_PX_PER_SECOND * elapsed) / 1000;
      if (position >= period) position -= period;
      rail.scrollLeft = position;
    };
    frame = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(frame);
      visibility?.disconnect();
      for (const [type, handler] of listeners) rail.removeEventListener(type, handler);
    };
  }, [enabled, looping, pause, periodOf, railRef]);

  return { looping, pause };
};

export default useRailAutoScroll;
