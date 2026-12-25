import { spawn } from "node:child_process";
import { userInfo } from "node:os";

const MARK = "__tela_path__";
const READ_TIMEOUT_MS = 10_000;
const REFRESH_AFTER_MS = 60 * 60 * 1000;

/** The PATH of the user's own terminal. Startup files can be slow or print text, so only the marked value is taken. */
export function readUserShellPath(shell = process.env.SHELL || userInfo().shell || undefined,
  timeoutMs = READ_TIMEOUT_MS): Promise<string | undefined> {
  if (process.platform === "win32" || !shell) return Promise.resolve(undefined);
  return new Promise(resolve => {
    let text = "";
    const child = spawn(shell, ["-l", "-i", "-c", `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const finish = (value?: string) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      resolve(value || undefined);
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(); }, timeoutMs);
    child.once("error", () => finish());
    child.once("close", () => finish());
    child.stdout.on("data", (chunk: Buffer) => {
      text = (text + chunk.toString("utf8")).slice(-256 * 1024);
      // A startup file may leave a program holding this pipe, so do not wait for its end.
      const parts = text.split(MARK);
      if (parts.length > 2) finish(parts.at(-2));
    });
  });
}

/** Reads once at start, then again behind a command at most hourly, so a newly installed tool is found without a restart. */
export function userShellPath(read: () => Promise<string | undefined> = readUserShellPath, now = Date.now): () => Promise<string | undefined> {
  let checkedAt = now();
  let current = read();
  return () => {
    if (now() - checkedAt >= REFRESH_AFTER_MS) {
      checkedAt = now();
      const previous = current;
      void read().then(value => { if (value) current = Promise.resolve(value); });
      return previous;
    }
    return current;
  };
}
