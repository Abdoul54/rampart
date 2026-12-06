/** Window event: a navigation to another page started. */
export const NAVIGATION_START = "rampart:navigation-start";
export interface NavigationStart {
  to: string;
  /** The page it left: the loading state only shows while we're still there. */
  from: string;
}

/**
 * What a path's page is, for the loading state shown while navigating to it:
 * the title when it's known before the data, and what is loading, in words.
 */
const LISTS: Record<string, [title: string, loading: string]> = {
  containers: ["Containers", "Loading containers"],
  stacks: ["Stacks", "Loading stacks"],
  images: ["Images", "Loading images"],
  volumes: ["Volumes", "Loading volumes"],
  networks: ["Networks", "Loading networks"],
  posture: ["Posture", "Loading findings"],
  vulnerabilities: ["Vulnerabilities", "Loading images and their latest scans"],
};
const DETAILS: Record<string, string> = {
  containers: "Loading the container",
  stacks: "Loading the stack",
  images: "Loading the image",
  volumes: "Loading the volume",
  networks: "Loading the network",
  vulnerabilities: "Loading the image's vulnerabilities",
};

export function routeLoading(pathname: string): { title?: string; label: string } {
  const env = /^\/env\/[^/]+(?:\/([^/]+)(?:\/([^/]+))?)?/.exec(pathname);
  if (env) {
    const [, section, item] = env;
    if (!section) return { title: "Overview", label: "Loading the overview" };
    if (section === "stacks" && item === "new") return { title: "New stack", label: "Loading the editor" };
    if (item) return { label: DETAILS[section] ?? "Loading" };
    const list = LISTS[section];
    return list ? { title: list[0], label: list[1] } : { label: "Loading" };
  }
  if (pathname.startsWith("/audit")) return { title: "Audit log", label: "Loading the audit log" };
  if (pathname.startsWith("/settings")) return { label: "Loading settings" };
  return { label: "Loading" };
}
