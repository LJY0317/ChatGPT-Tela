import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { commandInvocation } from "./command-environment";
import { appendProcessOutput, type ProcessOutputState } from "./process-output";

export interface TerminalDimensions {
  readonly columns?: number;
  readonly rows?: number;
}

export function terminalDimensions(input: TerminalDimensions): void {
  for (const value of [input.columns, input.rows]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 1000)) {
      throw new Error("terminal dimensions must be integers from 1 to 1000");
    }
  }
}

export function terminalRequested(input: TerminalDimensions & { readonly tty?: boolean; readonly interactive?: boolean }) {
  terminalDimensions(input);
  if (input.tty !== undefined && typeof input.tty !== "boolean") throw new Error("tty must be a boolean");
  if (input.interactive !== undefined && typeof input.interactive !== "boolean") throw new Error("interactive must be a boolean");
  if (!input.tty && (input.columns !== undefined || input.rows !== undefined)) throw new Error("terminal dimensions require tty=true");
  return input.tty ? { columns: input.columns ?? 80, rows: input.rows ?? 24 } : undefined;
}

export function assertTerminalSupported(): void {
  if (typeof Bun === "undefined" || typeof Bun.Terminal !== "function"
    || typeof Bun.Terminal.prototype.write !== "function" || typeof Bun.Terminal.prototype.resize !== "function") {
    throw new Error("tty=true requires Bun.Terminal PTY/ConPTY support");
  }
}

/** Retain the exact legacy fingerprint for every non-PTY request. Resize and
 * output budgets are observations/controls, not a new command identity. */
export function commandIdentity(workspaceId: string, cwd: string, command: string, interactive: boolean,
  tty?: Required<TerminalDimensions>) {
  const legacy = ["tela-chat-exec-v1", workspaceId, cwd, command, interactive];
  return JSON.stringify(tty ? [...legacy, "tty", tty.columns, tty.rows] : legacy);
}

/** Use a dedicated terminal owned by the subprocess. POSIX EOF and process
 * exit are separate; ConPTY may require close after process exit to emit EOF. */
class PtyCommand extends EventEmitter {
  readonly process: Bun.Subprocess;
  readonly terminal: Bun.Terminal;
  #size: Required<TerminalDimensions>;
  #eof = false;
  #exited = false;
  #closing = false;
  #settled = false;

  constructor(invocation: ReturnType<typeof commandInvocation>, cwd: string, size: Required<TerminalDimensions>,
    output: ProcessOutputState) {
    super();
    this.#size = size;
    try {
      this.process = Bun.spawn([invocation.executable, ...invocation.args], {
        windowsVerbatimArguments: process.platform === "win32",
        cwd, env: { ...invocation.env, TERM: invocation.env.TERM ?? "xterm-256color" },
        terminal: {
          cols: size.columns, rows: size.rows,
          data: (_terminal, data) => appendProcessOutput(output, Buffer.from(data)),
          exit: (_terminal, code) => {
            if (code !== 0) output.truncated = true;
            this.#eof = true;
            this.#settle();
          },
        },
      });
    } catch (error) {
      throw new Error("Unable to start PTY/ConPTY command", { cause: error });
    }
    this.terminal = this.process.terminal!;
    queueMicrotask(() => this.emit("spawn"));
    void this.process.exited.then(() => {
      this.#exited = true;
      // Windows close may block on a running child. Do it only after its
      // confirmed exit, without waiting for the close-triggered EOF first.
      if (process.platform === "win32") this.#closeTerminal();
      this.#settle();
    }).catch(error => this.emit("error", error));
  }

  get pid() { return this.process.pid; }
  get exitCode() { return this.process.exitCode; }
  get signalCode() { return this.process.signalCode; }
  get inputAvailable() { return !this.#eof && !this.terminal.closed && this.exitCode === null && this.signalCode === null; }
  write(chars: string): void { this.terminal.write(chars); }
  resize(input: TerminalDimensions): void {
    const columns = input.columns ?? this.#size.columns, rows = input.rows ?? this.#size.rows;
    this.terminal.resize(columns, rows);
    this.#size = { columns, rows };
  }
  #closeTerminal(): void {
    if (this.terminal.closed || this.#closing) return;
    this.#closing = true;
    try { this.terminal.close(); }
    finally { this.#closing = false; }
  }
  #settle(): void {
    if (!this.#exited || !this.#eof || this.#closing || this.#settled) return;
    this.#settled = true;
    this.#closeTerminal();
    this.emit("close", this.exitCode, this.signalCode);
  }
}

export type CommandChild = ChildProcessWithoutNullStreams | PtyCommand;

export function spawnCommand(invocation: ReturnType<typeof commandInvocation>, cwd: string,
  options: { readonly interactive: boolean; readonly tty?: Required<TerminalDimensions>; readonly detached?: boolean },
  output: ProcessOutputState): CommandChild {
  // cmd /s /c strips the outer quotes. Preserve the inner shell syntax
  // verbatim instead of applying C runtime argv escaping to the command.
  if (process.platform === "win32") {
    invocation = { ...invocation, args: [...invocation.args.slice(0, -1), `"${invocation.args.at(-1)}"`] };
  }
  if (options.tty) {
    assertTerminalSupported();
    return new PtyCommand(invocation, cwd, options.tty, output);
  }
  const child = spawn(invocation.executable, [...invocation.args], {
    cwd, env: invocation.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: process.platform === "win32",
    ...(options.detached === undefined ? {} : { detached: options.detached }),
  });
  child.stdout.on("data", (chunk: Buffer) => appendProcessOutput(output, chunk));
  child.stderr.on("data", (chunk: Buffer) => appendProcessOutput(output, chunk));
  if (!options.interactive) child.stdin.end();
  return child;
}

export function commandInputAvailable(child: CommandChild): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null
    && (child instanceof PtyCommand ? child.inputAvailable : !child.stdin.destroyed && !child.stdin.writableEnded);
}

/** Resize and input are one authorized control. A non-PTY resize must fail
 * before writing any characters (including an interrupt). */
export function commandInput(child: CommandChild, chars?: string, dimensions: TerminalDimensions = {}): void {
  terminalDimensions(dimensions);
  const resize = dimensions.columns !== undefined || dimensions.rows !== undefined;
  if (resize && !(child instanceof PtyCommand)) throw new Error("terminal resize requires a live PTY");
  if (!commandInputAvailable(child)) throw new Error("process input is no longer available");
  if (child instanceof PtyCommand) {
    if (resize) child.resize(dimensions);
    if (chars) child.write(chars);
  } else if (chars) child.stdin.write(chars);
}
