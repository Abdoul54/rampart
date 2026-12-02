/** Stack detail tabs, in display order. Plain module so server pages can read it too. */
export const STACK_TABS = ["services", "findings", "editor", "output", "activity"] as const;
export type StackTab = (typeof STACK_TABS)[number];

export function parseStackTab(value: unknown): StackTab | undefined {
  return STACK_TABS.find((t) => t === value);
}
