import { describe, expect, it } from "vitest";
import { JobRunner } from "./jobs.ts";

describe("JobRunner.onChange", () => {
  it("fires with the job's scope when it starts and when it finishes, whatever the outcome", async () => {
    const runner = new JobRunner<"pull">();
    const changes: string[] = [];
    runner.onChange = (scope) => changes.push(scope);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => {
      settled = resolve;
    });
    runner.start({
      key: "env-1:nginx",
      kind: "pull",
      scope: "env-1",
      label: "nginx",
      startedBy: null,
      work: async () => {
        await done;
        throw new Error("registry down");
      },
      onFinished: () => settled(),
    });
    expect(changes).toEqual(["env-1"]);
    finish();
    await finished;
    await new Promise((r) => setImmediate(r));
    expect(changes).toEqual(["env-1", "env-1"]);
  });

  it("a failing listener never fails the job", async () => {
    const runner = new JobRunner<"pull">();
    runner.onChange = () => {
      throw new Error("socket gone");
    };
    const finished = new Promise<string>((resolve) => {
      runner.start({
        key: "k",
        kind: "pull",
        scope: "env-1",
        label: "nginx",
        startedBy: null,
        work: async () => ({ status: "succeeded", exitCode: 0 }),
        onFinished: (job) => resolve(job.status),
      });
    });
    expect(await finished).toBe("succeeded");
  });
});
