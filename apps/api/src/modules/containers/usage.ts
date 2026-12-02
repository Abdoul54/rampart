import type { ResourceUser } from "@bulkhead/shared";
import { isSelfContainer } from "./schema.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");

export type VolumeUser = ResourceUser & { destination: string; readOnly: boolean };

/** Which containers (any state) use which image, volume and network; and which are Bulkhead's own. */
export interface ResourceUsage {
  images: Map<string, ResourceUser[]>;
  volumes: Map<string, VolumeUser[]>;
  /** By network id. */
  networks: Map<string, ResourceUser[]>;
  self: { images: Set<string>; volumes: Set<string>; networks: Set<string> };
}

function push<T>(map: Map<string, T[]>, key: string, value: T) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** From `docker ps -a` summaries (one call covers all three resource kinds). */
export function resourceUsage(containers: Json[], selfContainerId: string | null): ResourceUsage {
  const usage: ResourceUsage = {
    images: new Map(),
    volumes: new Map(),
    networks: new Map(),
    self: { images: new Set(), volumes: new Set(), networks: new Set() },
  };
  for (const c of containers) {
    const id = str(c.Id);
    const user: ResourceUser = { id, name: str(arr(c.Names)[0]).replace(/^\//, ""), state: str(c.State) };
    const self = isSelfContainer({ id, labels: obj(c.Labels) }, selfContainerId);
    const imageId = str(c.ImageID);
    push(usage.images, imageId, user);
    if (self && imageId) usage.self.images.add(imageId);
    for (const m of arr(c.Mounts).map(obj)) {
      if (str(m.Type) !== "volume") continue;
      const name = str(m.Name);
      push(usage.volumes, name, { ...user, destination: str(m.Destination), readOnly: m.RW === false });
      if (self && name) usage.self.volumes.add(name);
    }
    for (const n of Object.values(obj(obj(c.NetworkSettings).Networks)).map(obj)) {
      const networkId = str(n.NetworkID);
      push(usage.networks, networkId, user);
      if (self && networkId) usage.self.networks.add(networkId);
    }
  }
  return usage;
}
