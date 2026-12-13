"use client";

import { SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { openCommandPalette } from "@/components/command-palette";

/** Sidebar entry point for the ⌘K palette (CLAUDE.md: sidebar has nav + ⌘K search). */
export function SearchButton() {
  const [mod, setMod] = useState("Ctrl");
  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) setMod("⌘");
  }, []);
  return (
    <button
      type="button"
      onClick={openCommandPalette}
      data-close-nav
      className="flex h-8 w-full items-center touch:h-11 gap-2 rounded-md px-2.5 text-left text-sm text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <SearchIcon className="size-3.5" aria-hidden="true" />
      <span className="flex-1">Search</span>
      <kbd className="font-mono text-xs max-md:hidden">{mod} K</kbd>
    </button>
  );
}
