import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import type { DockerClient, DockerFilters } from "../modules/environments/docker.ts";

type Json = Record<string, unknown>;
type DockerError = Error & { statusCode?: number; json?: { message: string } };

const httpError = (statusCode: number, message: string): DockerError =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } });

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

export interface FakeImageSpec {
  id?: string;
  tags?: string[];
  digests?: string[];
  size?: number;
  /** Unix seconds. */
  created?: number;
  user?: string;
  env?: string[];
  labels?: Record<string, string>;
  cmd?: string[];
  history?: Json[];
  /** Image HEALTHCHECK test. */
  healthcheck?: string[];
}

export interface FakeVolumeSpec {
  name: string;
  driver?: string;
  labels?: Record<string, string>;
  options?: Record<string, string> | null;
  size?: number;
}

export interface FakeNetworkSpec {
  id?: string;
  name: string;
  driver?: string;
  scope?: string;
  internal?: boolean;
  labels?: Record<string, string>;
  subnet?: string;
  gateway?: string;
  options?: Record<string, string>;
}

/** What a container uses, as the engine's container list reports it. */
export interface FakeContainerUse {
  id: string;
  name: string;
  state: string;
  imageId: string;
  mounts: string[];
  networks: string[];
}

/** Images, volumes and networks for FakeEngine. Usage comes from the engine's containers. */
export class FakeResources {
  readonly images = new Map<string, FakeImageSpec & { id: string }>();
  /** When set, image export (GET /images/{id}/get) fails with this status (403 = socket proxy without IMAGES=1). */
  exportStatus: number | null = null;
  /** Holds image exports halfway until it resolves. */
  exportGate: Promise<void> | null = null;
  /** When set, an export breaks off halfway with this message. */
  exportCut: string | null = null;
  /** Exports under way. */
  exporting = 0;
  readonly volumes = new Map<string, FakeVolumeSpec>();
  readonly networks = new Map<string, FakeNetworkSpec & { id: string }>();
  readonly calls: { op: string; ref?: string; opts?: unknown }[] = [];
  readonly failNext = new Map<string, DockerError>();
  /** Writes the pull's progress to `out` and ends it. Default: a small successful pull. */
  pullHandler: (opts: { fromImage: string; tag: string }, out: PassThrough, signal?: AbortSignal) => void | Promise<void>;
  dfGate: (() => Promise<void>) | null = null;
  dfCalls = 0;
  readonly #users: () => FakeContainerUse[];

  constructor(users: () => FakeContainerUse[]) {
    this.#users = users;
    for (const name of ["bridge", "host", "none"]) {
      this.addNetwork({ name, driver: name === "none" ? "null" : name, ...(name === "bridge" ? { subnet: "172.17.0.0/16", gateway: "172.17.0.1" } : {}) });
    }
    this.pullHandler = (opts, out) => {
      const write = (event: Json) => out.write(`${JSON.stringify(event)}\n`);
      const layer = hex(opts.fromImage).slice(0, 12);
      write({ status: `Pulling from ${opts.fromImage}`, id: opts.tag });
      write({ status: "Pulling fs layer", id: layer });
      write({ status: "Downloading", id: layer, progressDetail: { current: 500, total: 1000 }, progress: "[=====>     ]" });
      write({ status: "Download complete", id: layer });
      write({ status: "Pull complete", id: layer });
      const digest = `sha256:${hex(`${opts.fromImage}:${opts.tag}`)}`;
      write({ status: `Digest: ${digest}` });
      write({ status: `Status: Downloaded newer image for ${opts.fromImage}:${opts.tag}` });
      const tagged = opts.tag.startsWith("sha256:") ? [] : [`${opts.fromImage}:${opts.tag}`];
      this.addImage({ tags: tagged, digests: [`${opts.fromImage}@${digest}`], size: 7_000_000 });
      out.end();
    };
  }

  addImage(spec: FakeImageSpec): string {
    const id = spec.id ?? `sha256:${hex(JSON.stringify(spec.tags ?? spec.digests ?? Math.random()))}`;
    // A tag moves to the newest image that claims it, like Docker.
    for (const other of this.images.values()) other.tags = (other.tags ?? []).filter((t) => !(spec.tags ?? []).includes(t));
    this.images.set(id, { ...spec, id });
    return id;
  }

  addVolume(spec: FakeVolumeSpec): string {
    this.volumes.set(spec.name, spec);
    return spec.name;
  }

  addNetwork(spec: FakeNetworkSpec): string {
    const id = spec.id ?? hex(`net-${spec.name}`);
    this.networks.set(id, { ...spec, id });
    return id;
  }

  networkId(name: string): string {
    for (const n of this.networks.values()) if (n.name === name) return n.id;
    return hex(`net-${name}`);
  }

  #record(op: string, ref?: string, opts?: unknown) {
    this.calls.push({ op, ...(ref !== undefined ? { ref } : {}), ...(opts !== undefined ? { opts } : {}) });
    const fail = this.failNext.get(op);
    if (fail) {
      this.failNext.delete(op);
      throw fail;
    }
  }

  #findImage(ref: string) {
    const bare = ref.replace(/^sha256:/, "");
    for (const img of this.images.values()) {
      if (img.id === ref || img.id.slice(7).startsWith(bare) || (img.tags ?? []).includes(ref)) return img;
    }
    throw httpError(404, `No such image: ${ref}`);
  }

  #findNetwork(ref: string) {
    for (const n of this.networks.values()) if (n.id === ref || n.id.startsWith(ref) || n.name === ref) return n;
    throw httpError(404, `network ${ref} not found`);
  }

  #imageUsers(id: string) {
    return this.#users().filter((u) => u.imageId === id);
  }

  #imageJson(img: FakeImageSpec & { id: string }): Json {
    return {
      Id: img.id,
      ParentId: "",
      RepoTags: img.tags?.length ? img.tags : null,
      RepoDigests: img.digests ?? [],
      Created: img.created ?? 1_764_000_000,
      Size: img.size ?? 10_000_000,
      SharedSize: -1,
      Containers: -1,
      Labels: img.labels ?? null,
    };
  }

  #removeImage(img: FakeImageSpec & { id: string }) {
    this.images.delete(img.id);
    return [...(img.tags ?? []).map((t) => ({ Untagged: t })), { Deleted: img.id }];
  }

  #volumeJson(v: FakeVolumeSpec): Json {
    return {
      Name: v.name,
      Driver: v.driver ?? "local",
      Mountpoint: `/var/lib/docker/volumes/${v.name}/_data`,
      CreatedAt: "2026-11-20T10:00:00Z",
      Labels: v.labels ?? null,
      Scope: "local",
      Options: v.options ?? null,
    };
  }

  #networkJson(n: FakeNetworkSpec & { id: string }): Json {
    return {
      Id: n.id,
      Name: n.name,
      Created: "2026-11-20T10:00:00Z",
      Driver: n.driver ?? "bridge",
      Scope: n.scope ?? "local",
      Internal: n.internal ?? false,
      Attachable: false,
      EnableIPv6: false,
      IPAM: { Driver: "default", Config: n.subnet ? [{ Subnet: n.subnet, ...(n.gateway ? { Gateway: n.gateway } : {}) }] : [] },
      Labels: n.labels ?? {},
      Options: n.options ?? {},
    };
  }

  client(): Omit<DockerClient, "ping" | "version" | "info" | "listContainers" | "getContainer" | "getEvents"> {
    return {
      listImages: async (opts) => {
        this.#record("images.list", undefined, opts);
        return [...this.images.values()].map((i) => this.#imageJson(i));
      },
      getImage: (ref) => ({
        inspect: async () => {
          const img = this.#findImage(ref);
          return {
            ...this.#imageJson(img),
            Os: "linux",
            Architecture: "amd64",
            Config: {
              User: img.user ?? "",
              Env: img.env ?? [],
              Cmd: img.cmd ?? ["sh"],
              Entrypoint: null,
              WorkingDir: "",
              ExposedPorts: { "80/tcp": {} },
              Labels: img.labels ?? null,
              ...(img.healthcheck ? { Healthcheck: { Test: img.healthcheck } } : {}),
            },
            RootFS: { Type: "layers", Layers: ["sha256:aaa"] },
          };
        },
        get: async () => {
          this.#record("image.export", ref);
          const img = this.#findImage(ref);
          if (this.exportStatus) throw httpError(this.exportStatus, this.exportStatus === 403 ? "forbidden" : "export failed");
          const out = new PassThrough();
          this.exporting += 1;
          void Promise.resolve(this.exportGate).then(() =>
            setImmediate(() => {
              this.exporting -= 1;
              if (this.exportCut) out.destroy(new Error(this.exportCut));
              else out.end(`fake-tar:${img.id}`);
            }),
          );
          return out;
        },
        history: async () =>
          this.#findImage(ref).history ?? [{ Id: this.#findImage(ref).id, Created: 1_764_000_000, CreatedBy: "/bin/sh -c #(nop) CMD [\"sh\"]", Size: 0, Comment: "" }],
        remove: async (opts) => {
          this.#record("image.remove", ref, opts);
          const img = this.#findImage(ref);
          const users = this.#imageUsers(img.id);
          if (users.some((u) => u.state === "running")) {
            throw httpError(409, `conflict: unable to delete ${img.id.slice(7, 19)} (cannot be forced) - image is being used by running container ${users[0]?.id.slice(0, 12)}`);
          }
          if (users.length && !opts.force) {
            throw httpError(409, `conflict: unable to delete ${img.id.slice(7, 19)} (must be forced) - image is being used by stopped container ${users[0]?.id.slice(0, 12)}`);
          }
          if ((img.tags?.length ?? 0) > 1 && !opts.force && !img.tags?.includes(ref)) {
            throw httpError(409, `conflict: unable to delete ${img.id.slice(7, 19)} (must be forced) - image is referenced in multiple repositories`);
          }
          return this.#removeImage(img);
        },
      }),
      createImage: async (opts) => {
        this.#record("image.pull", `${opts.fromImage}:${opts.tag}`);
        const out = new PassThrough();
        opts.abortSignal?.addEventListener("abort", () => out.destroy(new Error("aborted")), { once: true });
        setImmediate(() => void this.pullHandler(opts, out, opts.abortSignal));
        return out;
      },
      pruneImages: async (opts) => {
        this.#record("images.prune", undefined, opts);
        const danglingOnly = (opts.filters as DockerFilters).dangling?.[0] !== "false";
        const deleted: Json[] = [];
        let space = 0;
        for (const img of [...this.images.values()]) {
          if (this.#imageUsers(img.id).length) continue;
          if (danglingOnly && img.tags?.length) continue;
          space += img.size ?? 10_000_000;
          deleted.push(...this.#removeImage(img));
        }
        return { ImagesDeleted: deleted.length ? deleted : null, SpaceReclaimed: space };
      },
      listVolumes: async () => {
        this.#record("volumes.list");
        return { Volumes: [...this.volumes.values()].map((v) => this.#volumeJson(v)), Warnings: null };
      },
      getVolume: (name) => ({
        inspect: async () => {
          const v = this.volumes.get(name);
          if (!v) throw httpError(404, `get ${name}: no such volume`);
          return this.#volumeJson(v);
        },
        remove: async (opts) => {
          this.#record("volume.remove", name, opts);
          if (!this.volumes.has(name)) throw httpError(404, `get ${name}: no such volume`);
          if (this.#users().some((u) => u.mounts.includes(name))) throw httpError(409, `remove ${name}: volume is in use`);
          this.volumes.delete(name);
        },
      }),
      listNetworks: async () => {
        this.#record("networks.list");
        return [...this.networks.values()].map((n) => this.#networkJson(n));
      },
      getNetwork: (ref) => ({
        inspect: async () => {
          const n = this.#findNetwork(ref);
          const containers: Json = {};
          for (const u of this.#users()) {
            if (u.networks.includes(n.name)) containers[u.id] = { Name: u.name, IPv4Address: "172.18.0.2/16", IPv6Address: "" };
          }
          return { ...this.#networkJson(n), Containers: containers };
        },
        remove: async () => {
          this.#record("network.remove", ref);
          const n = this.#findNetwork(ref);
          if (["bridge", "host", "none"].includes(n.name)) throw httpError(403, `${n.name} is a pre-defined network and cannot be removed`);
          if (this.#users().some((u) => u.networks.includes(n.name))) throw httpError(409, `error while removing network: network ${n.name} has active endpoints`);
          this.networks.delete(n.id);
        },
      }),
      pruneNetworks: async (opts) => {
        this.#record("networks.prune", undefined, opts);
        const deleted: string[] = [];
        for (const n of [...this.networks.values()]) {
          if (["bridge", "host", "none"].includes(n.name)) continue;
          if (this.#users().some((u) => u.networks.includes(n.name))) continue;
          this.networks.delete(n.id);
          deleted.push(n.name);
        }
        return { NetworksDeleted: deleted.length ? deleted : null };
      },
      df: async () => {
        this.dfCalls++;
        if (this.dfGate) await this.dfGate();
        this.#record("df");
        const users = this.#users();
        return {
          Volumes: [...this.volumes.values()].map((v) => ({
            ...this.#volumeJson(v),
            UsageData: { Size: v.size ?? -1, RefCount: users.filter((u) => u.mounts.includes(v.name)).length },
          })),
        };
      },
    };
  }
}
