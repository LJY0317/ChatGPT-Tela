export interface ErrorCapableWriteStream {
  write(chunk: string, callback?: (error?: Error | null) => void): boolean;
  on(event: "error", listener: (error: unknown) => void): unknown;
}

export function isBrokenPipeError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "EPIPE";
}

export function ignoreBrokenPipe(stream: Pick<ErrorCapableWriteStream, "on">): void {
  stream.on("error", error => {
    if (isBrokenPipeError(error)) return;
    throw error;
  });
}

export function writeStreamIgnoringBrokenPipe(
  stream: Pick<ErrorCapableWriteStream, "write">,
  text: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    try {
      stream.write(text, error => {
        if (!error) resolve(true);
        else if (isBrokenPipeError(error)) resolve(false);
        else reject(error);
      });
    } catch (error) {
      if (isBrokenPipeError(error)) resolve(false);
      else reject(error);
    }
  });
}
