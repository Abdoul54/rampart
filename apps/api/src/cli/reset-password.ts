/**
 * Reset a user's password and/or two-factor authentication from the server.
 *
 *   pnpm --filter api reset-password <email> [--reset-2fa] [--keep-password]     (dev)
 *   node apps/api/dist/reset-password.mjs <email> [--reset-2fa] [--keep-password]
 *
 * - default: set a new password;
 * - --reset-2fa: also remove the user's 2FA (lost authenticator);
 * - --reset-2fa --keep-password: remove 2FA only, no password prompt.
 *
 * Prompts twice for the new password (hidden on a terminal; when stdin is not
 * a TTY, reads two lines). Revokes all of the user's sessions and writes audit
 * rows with actor "cli".
 */
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import { bootstrap } from "../bootstrap.ts";
import { parseResetArgs, RESET_USAGE, ResetPasswordError, resetPassword } from "../modules/auth/reset-password.ts";

function promptHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          reject(new ResetPasswordError("Cancelled"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readPasswords(): Promise<[string, string]> {
  if (process.stdin.isTTY) {
    const first = await promptHidden("New password (min 12 characters): ");
    const second = await promptHidden("Repeat new password: ");
    return [first, second];
  }
  // Non-interactive: first two lines of stdin.
  const lines: string[] = [];
  for await (const line of createInterface({ input: process.stdin })) {
    lines.push(line);
    if (lines.length === 2) break;
  }
  return [lines[0] ?? "", lines[1] ?? ""];
}

async function main() {
  const args = parseResetArgs(process.argv.slice(2));
  if (!args) {
    console.error(RESET_USAGE);
    process.exit(2);
  }
  const { email } = args;

  const { db, auth } = bootstrap();
  try {
    let password: string | null = null;
    if (!args.keepPassword) {
      const [first, confirm] = await readPasswords();
      if (first !== confirm) throw new ResetPasswordError("Passwords don't match");
      password = first;
    }

    const result = await resetPassword({ db, auth }, {
      email,
      password,
      resetTwoFactor: args.resetTwoFactor,
      actor: "cli",
      osUser: userInfo().username,
    });
    const what = [result.passwordReset ? "Password" : null, result.twoFactorReset ? "two-factor authentication" : null]
      .filter(Boolean)
      .join(" and ");
    console.log(
      `${what} reset for ${email}. Signed out of ${result.sessionsRevoked} session(s). Recorded in the audit log.`,
    );
  } catch (error) {
    if (error instanceof ResetPasswordError) {
      console.error(error.message);
      process.exitCode = 1;
    } else throw error;
  } finally {
    db.$client.close();
  }
}

await main();
