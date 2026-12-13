"use client";

import { cn } from "@rampart/ui/lib/utils";
import { useState } from "react";

/**
 * The dot before a status label (the label always says it too). While the
 * thing is changing (`changing`: stopping, deploying, restarting) it pulses;
 * when the change lands it takes its new colour with one small settle
 * (motion.css, `.status-land`). Mounting never animates: a page that opens on
 * a settled state just shows it.
 */
export function StatusDot({ colour, changing = false, className }: { colour: string; changing?: boolean; className?: string }) {
  const [was, setWas] = useState(changing);
  const [landing, setLanding] = useState(false);
  if (changing !== was) {
    setWas(changing);
    setLanding(!changing);
  }
  return (
    <span
      aria-hidden="true"
      onAnimationEnd={(e) => e.animationName === "status-land" && setLanding(false)}
      className={cn("inline-block size-2 shrink-0 rounded-full", colour, changing && "status-pulse", landing && "status-land", className)}
    />
  );
}
