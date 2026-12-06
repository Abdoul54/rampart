/**
 * Spring presets for Motion (CLAUDE.md, "Motion"). Springs are for what a user
 * can interrupt or that carries momentum; everything else is a CSS transition
 * on the tokens in globals.css.
 *
 * Apple's model: `bounce` is overshoot (0 = critically damped), `duration` is
 * how fast it gets there (a spring has no fixed duration; this is its
 * perceptual response).
 */
import type { Transition } from "motion/react"

/** Default: no overshoot. Indicators, layout changes, anything that just moves. */
export const spring = { type: "spring", bounce: 0, duration: 0.35 } satisfies Transition

/** Small, quick moves (a pill changing size, a value settling). */
export const springSnappy = { type: "spring", bounce: 0, duration: 0.25 } satisfies Transition

/** Only after a gesture with momentum (a flick, a drag release). Never on a plain open. */
export const springMomentum = { type: "spring", bounce: 0.2, duration: 0.4 } satisfies Transition

/**
 * The Activity island changing shape. A touch of overshoot is allowed here
 * only: it is a physical object growing out of the sidebar, and it is rare
 * (a few times a day).
 */
export const springIsland = { type: "spring", bounce: 0.15, duration: 0.45 } satisfies Transition

/** The CSS --ease-out curve, for Motion tweens that must match CSS transitions. */
export const easeOut = [0.23, 1, 0.32, 1] as const
