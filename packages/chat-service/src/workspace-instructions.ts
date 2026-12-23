import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import { resolveExistingWorkspacePath } from "./paths";

const INSTRUCTION_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
const SKIPPED_DIRECTORIES = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "venv", "dist", "build", "target"]);
const MAX_ROOT_INSTRUCTION_BYTES = 128 * 1024;
const MAX_TOTAL_ROOT_INSTRUCTION_BYTES = 256 * 1024;
const MAX_DISCOVERED_INSTRUCTION_FILES = 128;
const MAX_SCANNED_DIRECTORIES = 4_096;
const MAX_SCAN_DEPTH = 16;

export interface ChatLoadedInstruction {
  readonly path: string;
  readonly content: string;
  readonly source: "global" | "workspace";
  readonly scope: "user" | "project";
}

export interface ChatWorkspaceInstructionContext {
  readonly instructionRevision: string;
  readonly instructionsUnchanged: boolean;
  readonly instructions: readonly ChatLoadedInstruction[];
  readonly availableInstructionFiles: readonly string[];
  readonly instructionScanComplete: boolean;
  readonly globalInstructionStatus: "loaded" | "oversized" | "missing" | "unreadable";
}

function portableRelative(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

function readInstruction(root: string, path: string): { readonly bytes: number; readonly content: string } {
  const absolute = resolveExistingWorkspacePath(root, path);
  const stat = statSync(absolute);
  if (!stat.isFile()) throw new Error(`workspace instruction is not a regular file: ${path}`);
  const bytes = readFileSync(absolute);
  if (bytes.includes(0)) throw new Error(`workspace instruction appears to be binary: ${path}`);
  return Object.freeze({ bytes: bytes.byteLength, content: bytes.toString("utf8") });
}

const REVISION_LENGTH = 12;
const MAX_REMEMBERED_ROOTS = 256;
/** Nested files found by the last discovery, so a later check needs no folder walk. */
const nestedFiles = new Map<string, readonly string[]>();

function contentHash(read: () => Buffer | string): string {
  try { return createHash("sha256").update(read()).digest("hex"); }
  catch (error) { return `unavailable:${(error as NodeJS.ErrnoException).code ?? "refused"}`; }
}

/** One short value for the text of every instruction file known for this folder. */
function revisionOf(root: string, globalPath: string, nested: readonly string[],
  loaded: ReadonlyMap<string, string> = new Map()): string {
  const rows: (readonly [string, string])[] = [["global", contentHash(() => loaded.get("global") ?? readFileSync(globalPath))]];
  for (const name of readdirSync(root).filter(name => INSTRUCTION_NAMES.has(name)).sort()) {
    rows.push([name, contentHash(() => loaded.get(name) ?? readFileSync(resolveExistingWorkspacePath(root, name)))]);
  }
  for (const path of nested) rows.push([path, contentHash(() => readFileSync(resolveExistingWorkspacePath(root, path)))]);
  return createHash("sha256").update("tela-chat-instructions-v2\0")
    .update(JSON.stringify([resolve(root), rows])).digest("hex").slice(0, REVISION_LENGTH);
}

function globalInstructionFile(codexHome?: string): string {
  return resolve(codexHome ?? resolve(homedir(), ".codex"), "AGENTS.md");
}

/**
 * The revision that open_workspace would report now. Every tool result carries it, so a
 * conversation that keeps using an open workspace can see that its instructions changed.
 */
export function currentInstructionRevision(root: string, codexHome?: string): string {
  const nested = nestedFiles.get(root);
  if (!nested) return discoverWorkspaceInstructions(root, codexHome === undefined ? {} : { codexHome }).instructionRevision;
  return revisionOf(root, globalInstructionFile(codexHome), nested);
}

/**
 * Discover explicit workspace instruction files without silently injecting nested context.
 * Root instructions are loaded when bounded; nested instructions are advertised for an explicit read
 * before work under that subtree. Directory traversal is deterministic and bounded so opening a workspace
 * cannot become an unbounded repository crawl.
 */
export function discoverWorkspaceInstructions(root: string, options: {
  readonly codexHome?: string;
  readonly knownInstructionRevision?: string;
} = {}): ChatWorkspaceInstructionContext {
  const loaded: ChatLoadedInstruction[] = [];
  const available = new Set<string>();
  let loadedBytes = 0;
  let scanComplete = true;
  let globalInstructionStatus: ChatWorkspaceInstructionContext["globalInstructionStatus"] = "missing";

  // Standalone Chat has no Native instruction-revision channel. Read only the
  // conventional user Codex home file; workspace roots do not authorize arbitrary
  // reads elsewhere on the filesystem. Re-resolve it on each explicit discovery.
  const globalInstructionPath = globalInstructionFile(options.codexHome);
  try {
    const fileStat = statSync(globalInstructionPath);
    if (!fileStat.isFile()) throw new Error("global Codex instructions must be a regular file");
    if (fileStat.size > MAX_ROOT_INSTRUCTION_BYTES) {
      globalInstructionStatus = "oversized";
      scanComplete = false;
    } else {
      const bytes = readFileSync(globalInstructionPath);
      if (bytes.includes(0)) throw new Error("global Codex instructions appear to be binary");
      const instruction = { bytes: bytes.byteLength, content: bytes.toString("utf8") };
      loaded.push(Object.freeze({ path: options.codexHome ? globalInstructionPath : "~/.codex/AGENTS.md", content: instruction.content, source: "global", scope: "user" }));
      loadedBytes += instruction.bytes;
      globalInstructionStatus = "loaded";
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      globalInstructionStatus = "unreadable";
      scanComplete = false;
    }
  }

  const rootEntries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of rootEntries) {
    if (!INSTRUCTION_NAMES.has(entry.name) || entry.isDirectory()) continue;
    const instruction = readInstruction(root, entry.name);
    if (instruction.bytes <= MAX_ROOT_INSTRUCTION_BYTES
      && loadedBytes + instruction.bytes <= MAX_TOTAL_ROOT_INSTRUCTION_BYTES) {
      loaded.push(Object.freeze({ path: entry.name, content: instruction.content, source: "workspace", scope: "project" }));
      loadedBytes += instruction.bytes;
    } else {
      available.add(entry.name);
    }
  }

  const queue: Array<{ readonly absolute: string; readonly depth: number }> = rootEntries
    .filter(entry => entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name))
    .map(entry => ({ absolute: resolve(root, entry.name), depth: 1 }));
  let scannedDirectories = 0;

  while (queue.length > 0) {
    if (scannedDirectories >= MAX_SCANNED_DIRECTORIES || available.size >= MAX_DISCOVERED_INSTRUCTION_FILES) {
      scanComplete = false;
      break;
    }
    const current = queue.shift()!;
    scannedDirectories += 1;
    if (current.depth > MAX_SCAN_DEPTH) {
      scanComplete = false;
      continue;
    }
    let entries;
    try {
      entries = readdirSync(current.absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      scanComplete = false;
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          queue.push({ absolute: resolve(current.absolute, entry.name), depth: current.depth + 1 });
        }
        continue;
      }
      if (!INSTRUCTION_NAMES.has(entry.name)) continue;
      const path = portableRelative(root, resolve(current.absolute, entry.name));
      try {
        const absolute = resolveExistingWorkspacePath(root, path);
        if (!statSync(absolute).isFile()) throw new Error("workspace instruction is not a regular file");
        available.add(path);
      } catch {
        // An instruction-shaped path that cannot be proven inside the workspace is not safe to advertise.
        scanComplete = false;
      }
      if (available.size >= MAX_DISCOVERED_INSTRUCTION_FILES) {
        scanComplete = false;
        break;
      }
    }
  }

  const context = {
    instructions: Object.freeze(loaded),
    availableInstructionFiles: Object.freeze([...available].sort()),
    instructionScanComplete: scanComplete,
    globalInstructionStatus,
  };
  // The caller supplies a revision only when its exact prior result remains in context.
  // No server-side cache or Native revision can establish delivery to a new Chat.
  const nested = context.availableInstructionFiles.filter(path => path.includes("/"));
  nestedFiles.delete(root);
  nestedFiles.set(root, nested);
  if (nestedFiles.size > MAX_REMEMBERED_ROOTS) nestedFiles.delete(nestedFiles.keys().next().value!);
  // Hash the text being returned, so an edit during discovery still changes the next revision.
  const instructionRevision = revisionOf(root, globalInstructionPath, nested,
    new Map(loaded.map(row => [row.source === "global" ? "global" : row.path, row.content])));
  const instructionsUnchanged = options.knownInstructionRevision === instructionRevision;
  return Object.freeze({ ...context, instructionRevision, instructionsUnchanged,
    instructions: instructionsUnchanged ? Object.freeze([]) : context.instructions });
}
