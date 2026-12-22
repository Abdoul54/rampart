"use client";

import { useMemo, useState } from "react";

/*
 * Rows picked in a list, for bulk actions. The list page owns the selection
 * (its toolbar, table and action bar share it); the table says which rows show
 * and in what order.
 */

type Ids = ReadonlySet<string>;

export function toggle(ids: Ids, id: string): Ids {
  const next = new Set(ids);
  if (!next.delete(id)) next.add(id);
  return next;
}

/**
 * Shift-click: every row from the last one touched (`anchor`) to this one takes
 * the state this one is about to get. A plain toggle without an anchor on screen.
 */
export function toggleRange(ids: Ids, order: readonly string[], anchor: string | null, id: string): Ids {
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(id);
  if (from < 0 || to < 0) return toggle(ids, id);
  const select = !ids.has(id);
  const next = new Set(ids);
  for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
    if (select) next.add(x);
    else next.delete(x);
  }
  return next;
}

/** Only what the list still shows: a filter never leaves a hidden row selected. */
export function retain(ids: Ids, order: readonly string[]): Ids {
  const shown = new Set(order);
  const kept = [...ids].filter((id) => shown.has(id));
  return kept.length === ids.size ? ids : new Set(kept);
}

interface State {
  ids: Ids;
  /** The last row toggled: where a shift-click range starts. */
  anchor: string | null;
  /** Phones: the select mode is on (it stays on with nothing selected). */
  mode: boolean;
  /** The last change came from the keyboard: the action bar shows without motion. */
  viaKeyboard: boolean;
}

const EMPTY: State = { ids: new Set(), anchor: null, mode: false, viaKeyboard: false };

export interface Selection {
  ids: Ids;
  /** Something is selected, or a phone's select mode is on. */
  selecting: boolean;
  viaKeyboard: boolean;
  /** Turn on the select mode (phones, where the checkboxes are hidden until then). */
  begin: () => void;
  /** Select nothing, and leave the select mode. */
  clear: () => void;
  pick: (id: string, order: readonly string[], how?: { range?: boolean; keyboard?: boolean }) => void;
  /** Every row shown; or none, when all of them already are. */
  pickAll: (order: readonly string[], how?: { keyboard?: boolean; only?: "select" }) => void;
  retain: (order: readonly string[]) => void;
}

export function useSelection(): Selection {
  const [state, setState] = useState<State>(EMPTY);
  // The same functions for the page's life: rows and effects can depend on them.
  const actions = useMemo(
    (): Pick<Selection, "begin" | "clear" | "pick" | "pickAll" | "retain"> => ({
      begin: () => setState((s) => ({ ...s, mode: true, viaKeyboard: false })),
      clear: () => setState(EMPTY),
      pick: (id, order, { range = false, keyboard = false } = {}) =>
        setState((s) => ({ ...s, ids: range ? toggleRange(s.ids, order, s.anchor, id) : toggle(s.ids, id), anchor: id, viaKeyboard: keyboard })),
      pickAll: (order, { keyboard = false, only } = {}) =>
        setState((s) => {
          const all = order.length > 0 && order.every((id) => s.ids.has(id));
          return { ...s, ids: all && only !== "select" ? new Set() : new Set(order), anchor: null, viaKeyboard: keyboard };
        }),
      retain: (order) =>
        setState((s) => {
          const ids = retain(s.ids, order);
          return ids === s.ids ? s : { ...s, ids };
        }),
    }),
    [],
  );
  return useMemo(
    () => ({ ids: state.ids, selecting: state.mode || state.ids.size > 0, viaKeyboard: state.viaKeyboard, ...actions }),
    [state, actions],
  );
}
