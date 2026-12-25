/**
 * A delegated Web conversation gets its own name for an opened folder: the folder's workspace ID, "~" and
 * the conversation's ID. Hosts open a new connection per call, so this is what tells whose call it was.
 */
const JOB_WORKSPACE = /^(.+)~([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
export function jobWorkspaceId(workspaceId: string, jobId: string): string { return `${workspaceId}~${jobId}`; }
export function parseJobWorkspaceId(value: unknown): { readonly workspaceId: string; readonly jobId: string } | undefined {
  const match = typeof value === "string" ? JOB_WORKSPACE.exec(value) : null;
  return match ? { workspaceId: match[1]!, jobId: match[2]! } : undefined;
}
