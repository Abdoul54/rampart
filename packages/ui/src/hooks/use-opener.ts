"use client"

import * as React from "react"

/** What a menu item was opened from: the menu closes with it, its trigger stays. */
function lasting(el: Element): Element | null {
  const menu = el.closest("[role=menu], [role=listbox]")
  if (!menu?.id) return el
  return document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`) ?? el
}

/** The focus went on while this dialog was closing: into ⌘K, another dialog, a field. */
function movedOn(popup: HTMLElement | null): boolean {
  const active = document.activeElement
  if (!popup || !active || active === document.body || popup.contains(active)) return false
  // Something closing too, or the markers around a dialog that keep Tab inside it.
  return !active.closest("[data-closed], [data-base-ui-focus-guard]")
}

/**
 * For a dialog's popup: closing it gives the focus back to whatever opened it,
 * also when it opens from state rather than from its own trigger. Unless the
 * focus has gone somewhere else by then: a dialog fades out for a moment, and
 * taking the focus back from ⌘K would send what's being typed to the page.
 * (Base UI has the same rule, but not for a `finalFocus` that is a function.)
 *
 * The opener is read while the dialog first renders: once it's in the page its
 * first field may already have the focus. Call it in a component that mounts
 * with the dialog (inside its portal). If the opener is gone (a removed row, a
 * bar that closed), whatever held it and can take the focus gets it.
 */
export function useOpener() {
  const [opener] = React.useState(() => {
    const active = document.activeElement
    if (!active || active === document.body) return []
    const chain = [lasting(active)]
    for (let el = chain[0]?.parentElement; el; el = el.parentElement) if (el.hasAttribute("tabindex")) chain.push(el)
    return chain
  })
  // Kept after React lets go of the ref: the focus goes back once the dialog has unmounted.
  const popup = React.useRef<HTMLElement | null>(null)
  const ref = React.useCallback((el: HTMLElement | null) => {
    if (el) popup.current = el
  }, [])
  const finalFocus = React.useCallback(
    () => !movedOn(popup.current) && (opener.find((el): el is HTMLElement => el instanceof HTMLElement && el.isConnected) ?? true),
    [opener]
  )
  return { ref, finalFocus }
}
