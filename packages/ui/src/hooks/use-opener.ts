"use client"

import * as React from "react"

/** What a menu item was opened from: the menu closes with it, its trigger stays. */
function lasting(el: Element): Element | null {
  const menu = el.closest("[role=menu], [role=listbox]")
  if (!menu?.id) return el
  return document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`) ?? el
}

/**
 * For a dialog's `finalFocus`: closing it gives the focus back to whatever
 * opened it, also when it opens from state rather than from its own trigger.
 *
 * Read while the dialog first renders: once it's in the page its first field
 * may already have the focus. Call it in a component that mounts with the
 * dialog (inside its portal). If the opener is gone (a removed row, a bar that
 * closed), whatever held it and can take the focus gets it.
 */
export function useOpener(): () => HTMLElement | true {
  const [opener] = React.useState(() => {
    const active = document.activeElement
    if (!active || active === document.body) return []
    const chain = [lasting(active)]
    for (let el = chain[0]?.parentElement; el; el = el.parentElement) if (el.hasAttribute("tabindex")) chain.push(el)
    return chain
  })
  return React.useCallback(
    () => opener.find((el): el is HTMLElement => el instanceof HTMLElement && el.isConnected) ?? true,
    [opener]
  )
}
