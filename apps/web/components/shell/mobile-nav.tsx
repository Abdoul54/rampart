"use client";

import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@rampart/ui/components/sheet";
import { MenuIcon } from "lucide-react";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useNarrow } from "@/lib/use-narrow";

interface MobileNav {
  open: boolean;
  setOpen: (open: boolean) => void;
  trigger: React.RefObject<HTMLButtonElement | null>;
}

const MobileNavContext = createContext<MobileNav | null>(null);

export function MobileNavProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  return <MobileNavContext.Provider value={{ open, setOpen, trigger }}>{children}</MobileNavContext.Provider>;
}

/** The header's menu button: only below `md`, where it opens the sidebar. */
export function MobileMenuButton() {
  const nav = useContext(MobileNavContext);
  if (!nav) return null;
  return (
    <button
      ref={nav.trigger}
      type="button"
      aria-label="Open navigation"
      aria-expanded={nav.open}
      onClick={() => nav.setOpen(true)}
      className="-ml-3 flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 md:hidden"
    >
      <MenuIcon aria-hidden="true" className="size-5" />
    </button>
  );
}

/**
 * Where the sidebar lives: a column beside the main panel from `md` up, and
 * below it a sheet from the left (focus stays inside, Escape and the scrim
 * close it, and so does following any link in it). One copy of the sidebar
 * at a time, so its state (the nav indicator, the environment menu) is never
 * duplicated.
 *
 * The Activity island follows: at the bottom of the sidebar when it is a
 * column, and on phones a pill floating at the bottom of the screen, so a
 * running job is never hidden behind the closed sheet.
 */
export function SidebarFrame({ children, island, footer }: { children: React.ReactNode; island: React.ReactNode; footer: React.ReactNode }) {
  const nav = useContext(MobileNavContext);
  const narrow = useNarrow();
  const pathname = usePathname();
  const setOpen = nav?.setOpen;

  // Arrived somewhere (a link, ⌘K, back): the sheet has done its job.
  useEffect(() => setOpen?.(false), [pathname, setOpen]);
  // Grown past `md` with the sheet open: the column takes over.
  useEffect(() => {
    if (!narrow) setOpen?.(false);
  }, [narrow, setOpen]);

  if (!narrow || !nav) {
    return (
      <aside className="glass-thin glass-rim relative my-2 mr-2 ml-2 hidden min-h-0 w-56 shrink-0 flex-col rounded-xl md:flex">
        {children}
        <div className="mt-auto flex shrink-0 flex-col gap-1.5 p-2">
          {island}
          {footer}
        </div>
      </aside>
    );
  }

  return (
    <>
      <Sheet open={nav.open} onOpenChange={nav.setOpen}>
        <SheetContent side="left" finalFocus={nav.trigger} className="w-64 max-w-[85vw] gap-0 p-0 pb-[env(safe-area-inset-bottom)]">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <SheetDescription className="sr-only">Pages, environments and search</SheetDescription>
          {/* A link followed to the page already open doesn't change the URL: close on the click too. Search closes it for the palette. */}
          <div
            className="flex min-h-0 flex-1 flex-col overflow-y-auto"
            onClickCapture={(e) => {
              if ((e.target as Element).closest("a[href], [data-close-nav]")) nav.setOpen(false);
            }}
          >
            {children}
            <div className="mt-auto p-2">{footer}</div>
          </div>
        </SheetContent>
      </Sheet>
      <div data-floating className="pointer-events-none fixed inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-40 [&>*]:pointer-events-auto">{island}</div>
    </>
  );
}
