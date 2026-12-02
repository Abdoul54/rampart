/** Container detail tabs, in display order. Plain module so server pages can read it too. */
export const CONTAINER_TABS = ["overview", "findings", "logs", "terminal", "env", "inspect", "activity"] as const;
export type ContainerTab = (typeof CONTAINER_TABS)[number];

export function parseContainerTab(value: unknown): ContainerTab | undefined {
  return CONTAINER_TABS.find((t) => t === value);
}
