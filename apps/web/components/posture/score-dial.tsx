"use client";

import type { Grade } from "@rampart/shared";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { cn } from "@rampart/ui/lib/utils";
import { useId } from "react";
import { GradeBadge } from "./parts";

/** A half-ring, left to right over the top: centre (38, 38), radius 33. */
const ARC = "M 5 38 A 33 33 0 0 1 71 38";

/**
 * The environment's score as a dial (Overview). The violet arc is the score,
 * out of 100; the grade sits next to it, so the number never relies on the
 * colour. The arc is a full half-ring turned back by what is missing, under a
 * clip that hides everything below the centre line: drawing in or changing is
 * a rotation (motion.css, `.score-dial-arc`).
 */
export function ScoreDial({ score, grade, className }: { score: number; grade: Grade; className?: string }) {
  const clip = useId();
  const value = Math.max(0, Math.min(100, score));
  return (
    <span className={cn("flex items-end gap-2.5", className)}>
      <span
        role="meter"
        aria-label="Posture score"
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${value} out of 100, grade ${grade}`}
        className="relative block h-10 w-[76px] shrink-0"
      >
        <svg viewBox="0 0 76 40" className="absolute inset-0 size-full" aria-hidden="true">
          <defs>
            <clipPath id={clip}>
              <rect x={0} y={0} width={76} height={38} />
            </clipPath>
          </defs>
          <path d={ARC} fill="none" className="stroke-border" strokeWidth={5} />
          <g clipPath={`url(#${clip})`}>
            <path
              d={ARC}
              fill="none"
              className="score-dial-arc stroke-primary"
              strokeWidth={5}
              style={{ "--dial-angle": `${(value / 100) * 180 - 180}deg` } as React.CSSProperties}
            />
          </g>
        </svg>
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 flex justify-center font-mono text-base leading-5 font-medium text-foreground">
          <RollingNumber value={value} />
        </span>
      </span>
      <GradeBadge grade={grade} className="mb-px" />
    </span>
  );
}
