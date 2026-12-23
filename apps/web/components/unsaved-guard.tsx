"use client";

import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { guard } from "@/lib/unsaved";

/**
 * Leaving an editor with changes asks first. Render `element` inside the
 * editor (inside its dialog, when it's in one, so Escape and a click outside
 * only answer the question). Close such a dialog through `leave`.
 */
export function useUnsavedGuard(dirty: boolean, /** What would be lost, as a sentence. */ what: React.ReactNode) {
  const router = useRouter();
  const [proceed, setProceed] = useState<(() => void) | null>(null);
  const release = useRef<() => void>(() => {});
  const keep = useRef<HTMLButtonElement>(null);

  const ask = useCallback((go: () => void) => setProceed(() => go), []);
  useEffect(() => {
    if (!dirty) return;
    release.current = guard(ask, (href) => router.push(href));
    return () => release.current();
  }, [dirty, ask, router]);

  const leave = (go: () => void) => (dirty ? ask(go) : go());

  const element = (
    <Dialog open={proceed !== null} onOpenChange={(open) => !open && setProceed(null)}>
      <DialogContent role="alertdialog" className="sm:max-w-sm" showCloseButton={false} initialFocus={keep}>
        <DialogHeader>
          <DialogTitle>Discard your changes?</DialogTitle>
          <DialogDescription>{what}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="destructive"
            onClick={() => {
              setProceed(null);
              release.current();
              proceed?.();
            }}
          >
            Discard changes
          </Button>
          <Button ref={keep} variant="secondary" onClick={() => setProceed(null)}>
            Keep editing
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return { leave, element };
}
