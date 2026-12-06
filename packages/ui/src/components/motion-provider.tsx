"use client"

import { domAnimation, LazyMotion, MotionConfig } from "motion/react"
import { spring } from "@rampart/ui/lib/motion"

/**
 * Motion for the whole app, loaded lazily with the small feature set.
 * `strict`: only the light `m.*` components are allowed (a stray `motion.div`
 * would pull the full bundle and throws in development).
 * `reducedMotion="user"`: under prefers-reduced-motion, transforms are skipped
 * and opacity still animates.
 */
function MotionProvider({ children }: { children: React.ReactNode }) {
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user" transition={spring}>
        {children}
      </MotionConfig>
    </LazyMotion>
  )
}

const loadDomMax = () => import("@rampart/ui/lib/motion-max").then((m) => m.default)

/**
 * For the few components that animate layout (`layout`, `layoutId`): the
 * sidebar indicator and the Activity island. Loads domMax lazily, in its own
 * chunk; until it arrives they render in place without animating.
 */
function MotionLayoutProvider({ children }: { children: React.ReactNode }) {
  return (
    <LazyMotion features={loadDomMax} strict>
      {children}
    </LazyMotion>
  )
}

export { MotionLayoutProvider, MotionProvider }
