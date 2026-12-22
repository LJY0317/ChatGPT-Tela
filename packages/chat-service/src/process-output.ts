export const PROCESS_OUTPUT_LIMIT = 512 * 1024;
/** Longest wait one tool call may ask for. Hosts commonly stop waiting for a tool after 60 seconds. */
export const MAX_COMMAND_WAIT_MS = 45_000;
export function validateOutputBudget(tokens: number | undefined): void {
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > 100_000)) {
    throw new Error("max_output_tokens must be an integer from 1 to 100000");
  }
}

/** Approximate the requested token budget with a UTF-8 byte budget. Only the
 * returned observation is shortened; the authenticated retained tail and its
 * receipt are unchanged. Preserve a valid character boundary. */
export function limitProcessOutput<T extends { readonly output: string; readonly outputTruncated: boolean }>(
  result: T, tokens?: number,
): T {
  if (tokens === undefined || Buffer.byteLength(result.output) <= tokens * 4) return result;
  const bytes = Buffer.from(result.output);
  let offset = bytes.length - tokens * 4;
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
  return Object.freeze({ ...result, output: bytes.subarray(offset).toString("utf8"), outputTruncated: true });
}

export interface ProcessOutputState {
  chunks: Buffer[]; outputBytes: number; baseOffset: number; readOffset: number; truncated: boolean;
}
export function appendProcessOutput(session: ProcessOutputState, chunk: Buffer): void {
    if (chunk.length === 0) return;
    session.chunks.push(Buffer.from(chunk));
    session.outputBytes += chunk.length;
    while (session.outputBytes > PROCESS_OUTPUT_LIMIT) {
      const first = session.chunks[0]!;
      const removedBytes = Math.min(first.length, session.outputBytes - PROCESS_OUTPUT_LIMIT);
      if (removedBytes === first.length) session.chunks.shift();
      else session.chunks[0] = Buffer.from(first.subarray(removedBytes));
      session.outputBytes -= removedBytes;
      session.baseOffset += removedBytes;
      session.truncated = true;
    }
}

export function consumeProcessOutput(session: ProcessOutputState): { readonly output: string; readonly truncated: boolean } {
    const buffer = Buffer.concat(session.chunks);
    const localOffset = Math.max(0, session.readOffset - session.baseOffset);
    const output = buffer.subarray(localOffset).toString("utf8");
    session.readOffset = session.baseOffset + buffer.length;
    return { output, truncated: session.truncated && localOffset === 0 };
}
