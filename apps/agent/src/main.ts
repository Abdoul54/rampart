import { runCli } from "./cli.ts";

let stop: (() => void) | null = null;
let stopping = false;
const onSignal = () => {
  if (stopping) return;
  stopping = true;
  if (!stop) process.exit(0);
  // Close the tunnel ("going away"), then leave well inside Docker's 10 s.
  stop();
  setTimeout(() => process.exit(0), 3_000).unref();
};
process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);

const code = await runCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  onRunner: (runner) => {
    stop = () => runner.stop();
    if (stopping) runner.stop();
  },
});
process.exit(code);
