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

export interface MissingPage {
  title: string;
  description: string;
  action: { label: string; href: string };
}

/** What a detail page's list calls its rows: [one, the way back]. */
const MISSING: Record<string, [what: string, all: string]> = {
  containers: ["container", "See all containers"],
  stacks: ["stack", "See all stacks"],
  images: ["image", "See all images"],
  volumes: ["volume", "See all volumes"],
  networks: ["network", "See all networks"],
  vulnerabilities: ["image", "See all scanned images"],
};
const NO_PAGE = "Nothing is at this address, or your role doesn't open it.";

/**
 * What an address that leads nowhere says, and where it leads instead.
 * `envKnown`: the environment in the address is one this user can read.
 * Missing and forbidden read the same: no hint about what exists.
 */
export function missingPage(pathname: string, envKnown: boolean): MissingPage {
  const overview = { label: "Go to the overview", href: "/" };
  const env = /^(\/env\/[^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?/.exec(pathname);
  if (env && !envKnown) return { title: "No such environment", description: "It was removed, the address is wrong, or you don't have access to it.", action: overview };
  if (env) {
    const [, home = "/", section = "", item] = env;
    const list = MISSING[section];
    if (!list || !item) return { title: "No such page", description: NO_PAGE, action: { ...overview, href: home } };
    const action = { label: list[1], href: `${home}/${section}` };
    if (section === "stacks" && item === "new") return { title: "No such page", description: NO_PAGE, action };
    return {
      title: `No such ${list[0]}`,
      description: section === "containers" ? "It was removed, or recreated under a new ID: a stack does that on each deploy." : "It was removed, or the address is wrong.",
      action,
    };
  }
  const setting = /^\/settings\/(users|notifications)\/([^/]+)/.exec(pathname);
  if (setting && setting[2] !== "new") {
    const user = setting[1] === "users";
    return {
      title: user ? "No such user" : "No such channel",
      description: "It was removed, the address is wrong, or your role doesn't open it.",
      action: { label: user ? "See all users" : "See all channels", href: `/settings/${setting[1]}` },
    };
  }
  return { title: "No such page", description: NO_PAGE, action: overview };
}
