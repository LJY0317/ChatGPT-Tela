import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, type Dirent } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { ChatWorkspaceRegistry } from "./workspaces";
import { resolveExistingWorkspacePath, resolveWorkspaceDirectory } from "./paths";

const SKIPPED_SEARCH_DIRECTORIES = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "venv", "dist", "build", "target"]);
const MAX_DIRECTORY_ENTRIES = 400;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_FILES = 4_096;
const MAX_GIT_SEARCH_FILES = 20_000;
const BINARY_PROBE_BYTES = 8 * 1024;
const MAX_SEARCH_DIRECTORIES = 4_096;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 400;

export interface ChatDirectoryEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
}

export interface ChatDirectoryListing {
  readonly path: string;
  readonly entries: readonly ChatDirectoryEntry[];
  readonly hasMore: boolean;
}

export interface ChatTextSearchMatch {
  readonly path: string;
  readonly line: number;
  readonly preview: string;
}

export interface ChatTextSearchResult {
  readonly path: string;
  readonly matches: readonly ChatTextSearchMatch[];
  readonly filesScanned: number;
  readonly bytesScanned: number;
  readonly binaryFilesSkipped: number;
  readonly oversizedFilesSkipped: number;
  readonly hasMore: boolean;
  /** Covers the project files: what Git tracks or would add, or every searched folder outside Git. */
  readonly scanComplete: boolean;
  /** Present when files that Git ignores were only partly searched. */
  readonly ignoredFilesPartial?: true;
}

/** Project files in Git's own view, relative to the folder; undefined outside a usable repository. */
function gitProjectFiles(directory: string): readonly string[] | undefined {
  const list = (...selection: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", ...selection], {
    cwd: directory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  }).split("\0").filter(path => path && !path.endsWith("/"));
  try {
    // New files under dependency or build folders are output that nobody has ignored yet.
    return [...list("--cached"), ...list("--others", "--exclude-standard")
      .filter(path => !path.split("/").slice(0, -1).some(part => SKIPPED_SEARCH_DIRECTORIES.has(part)))];
  } catch { return undefined; }
}

function looksBinary(absolute: string): boolean {
  const descriptor = openSync(absolute, "r");
  try {
    const head = Buffer.alloc(BINARY_PROBE_BYTES);
    return head.subarray(0, readSync(descriptor, head, 0, head.length, 0)).includes(0);
  } finally { closeSync(descriptor); }
}

function portableRelative(root: string, absolute: string): string {
  const value = relative(root, absolute).split(sep).join("/");
  return value || ".";
}

function entryKind(entry: Dirent): ChatDirectoryEntry["kind"] {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) return "symlink";
  return "other";
}

function boundedPreview(line: string): string {
  if (line.length <= MAX_PREVIEW_CHARS) return line;
  return `${line.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

export class ChatExplorationTools {
  constructor(readonly workspaces: ChatWorkspaceRegistry) {}

  listDirectory(input: {
    readonly workspaceId: string;
    readonly path?: string;
    readonly limit?: number;
  }): ChatDirectoryListing {
    const workspace = this.workspaces.get(input.workspaceId);
    const absolute = resolveWorkspaceDirectory(workspace.root, input.path);
    const limit = input.limit ?? 200;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DIRECTORY_ENTRIES) {
      throw new Error(`directory limit must be an integer from 1 to ${MAX_DIRECTORY_ENTRIES}`);
    }
    const entries = readdirSync(absolute, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    return Object.freeze({
      path: portableRelative(workspace.root, absolute),
      entries: Object.freeze(entries.slice(0, limit).map(entry => Object.freeze({
        name: entry.name,
        kind: entryKind(entry),
      }))),
      hasMore: entries.length > limit,
    });
  }

  async searchText(input: {
    readonly workspaceId: string;
    readonly query: string;
    readonly path?: string;
    readonly caseSensitive?: boolean;
    readonly maxResults?: number;
  }): Promise<ChatTextSearchResult> {
    const workspace = this.workspaces.get(input.workspaceId);
    if (typeof input.query !== "string" || !input.query || input.query.includes("\u0000")) {
      throw new Error("search query is invalid");
    }
    const maxResults = input.maxResults ?? 50;
    if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > MAX_SEARCH_RESULTS) {
      throw new Error(`max_results must be an integer from 1 to ${MAX_SEARCH_RESULTS}`);
    }
    const start = input.path === undefined || input.path.trim() === "" || input.path === "."
      ? workspace.root
      : resolveExistingWorkspacePath(workspace.root, input.path);
    const startStat = lstatSync(start);
    const query = input.caseSensitive ? input.query : input.query.toLocaleLowerCase();
    const matches: ChatTextSearchMatch[] = [];
    const files: string[] = [];
    const directories: string[] = [];
    if (startStat.isFile()) files.push(start);
    else if (startStat.isDirectory()) directories.push(start);
    else throw new Error("search path is not a regular file or directory");

    let filesScanned = 0;
    let directoriesScanned = 0;
    let bytesScanned = 0;
    let binaryFilesSkipped = 0;
    let oversizedFilesSkipped = 0;
    let scanComplete = true;
    let ignoredFilesPartial = false;
    let hasMore = false;

    // Search the project's own files first. Ignored build output is often far
    // larger and must not use up the budget before the source is covered.
    const projectFiles = startStat.isDirectory() ? gitProjectFiles(start) : undefined;
    const project = new Map<string, string>();
    for (const path of projectFiles ?? []) {
      if (project.size >= MAX_GIT_SEARCH_FILES) { scanComplete = false; break; }
      const absolute = resolve(start, path);
      project.set(absolute.normalize("NFC"), absolute);
    }
    files.push(...project.values());
    const incomplete = (ignored: boolean) => { if (ignored) ignoredFilesPartial = true; else scanComplete = false; };
    const walkIsIgnored = projectFiles !== undefined;
    let walked = 0;
    while (directories.length > 0) {
      if (directoriesScanned >= MAX_SEARCH_DIRECTORIES || walked >= MAX_SEARCH_FILES) {
        incomplete(walkIsIgnored);
        break;
      }
      const directory = directories.shift()!;
      directoriesScanned += 1;
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        incomplete(walkIsIgnored);
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absolute = resolve(directory, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_SEARCH_DIRECTORIES.has(entry.name)) directories.push(absolute);
          continue;
        }
        if (!entry.isFile() || project.has(absolute.normalize("NFC"))) continue;
        if (walked >= MAX_SEARCH_FILES) {
          incomplete(walkIsIgnored);
          break;
        }
        files.push(absolute);
        walked += 1;
      }
    }

    for (const [position, absolute] of files.entries()) {
      const ignored = walkIsIgnored && position >= project.size;
      // A large project takes about a second; let other calls run in between.
      if (position % 200 === 199) await new Promise(resolveTurn => setImmediate(resolveTurn));
      let bytes: Buffer;
      try {
        const stat = lstatSync(absolute);
        if (!stat.isFile()) continue;
        if (looksBinary(absolute)) {
          filesScanned += 1;
          binaryFilesSkipped += 1;
          continue;
        }
        if (stat.size > MAX_SEARCH_FILE_BYTES) {
          oversizedFilesSkipped += 1;
          incomplete(ignored);
          continue;
        }
        if (bytesScanned + stat.size > MAX_SEARCH_TOTAL_BYTES) {
          incomplete(ignored);
          break;
        }
        bytes = readFileSync(absolute);
      } catch (error) {
        // Git lists a tracked file until its deletion is staged.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete(ignored);
        continue;
      }
      filesScanned += 1;
      bytesScanned += bytes.byteLength;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        const candidate = input.caseSensitive ? line : line.toLocaleLowerCase();
        if (!candidate.includes(query)) continue;
        matches.push(Object.freeze({
          path: portableRelative(workspace.root, absolute),
          line: index + 1,
          preview: boundedPreview(line),
        }));
        if (matches.length >= maxResults) {
          hasMore = true;
          scanComplete = false;
          break;
        }
      }
      if (hasMore) break;
    }

    return Object.freeze({
      path: portableRelative(workspace.root, start),
      matches: Object.freeze(matches),
      filesScanned,
      bytesScanned,
      binaryFilesSkipped,
      oversizedFilesSkipped,
      hasMore,
      scanComplete,
      ...(ignoredFilesPartial ? { ignoredFilesPartial: true as const } : {}),
    });
  }
}
