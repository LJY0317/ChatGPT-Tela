/**
 * An expected CLI refusal (busy profile, active lock, invalid usage, or blocked state)
 * that top-level CLI entrypoints report as a single actionable line without a stack trace.
 */
export class CliRefusalError extends Error {
  readonly exitCode: number;

  constructor(message: string, options?: ErrorOptions & { readonly exitCode?: number }) {
    const singleLine = message.replace(/[\r\n]+/g, " ").trim() || "Command refused.";
    super(singleLine, options);
    this.name = "CliRefusalError";
    const exitCode = options?.exitCode ?? 1;
    this.exitCode = Number.isSafeInteger(exitCode) && exitCode > 0 ? exitCode : 1;
  }
}

export function isCliRefusalError(error: unknown): error is CliRefusalError {
  return error instanceof CliRefusalError;
}

/**
 * Single top-level CLI error reporter shared by packaged and source entrypoints.
 * Expected refusals (classified by CliRefusalError) print one actionable line to
 * stderr without stack traces or bundled source excerpts. Unexpected errors keep
 * full diagnostics so bugs remain debuggable.
 */
export function reportCliError(
  error: unknown,
  io: {
    readonly writeStderr: (text: string) => void;
    readonly logUnexpected: (error: unknown) => void;
  } = {
    writeStderr: text => { process.stderr.write(text); },
    logUnexpected: value => { console.error(value); },
  },
): number {
  if (isCliRefusalError(error)) {
    io.writeStderr(`${error.message}\n`);
    return error.exitCode;
  }
  io.logUnexpected(error);
  return 1;
}
