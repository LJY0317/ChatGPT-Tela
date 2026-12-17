import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  lstatSync,
  realpathSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export interface ChatApprovedRootsConfig {
  readonly version: 1;
  readonly roots: readonly string[];
}

export function parseChatApprovedRootsConfig(value: unknown): ChatApprovedRootsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Tela Chat roots config must be an object");
  const item = value as Record<string, unknown>;
  if (item.version !== 1 || !Array.isArray(item.roots)) throw new Error("Tela Chat roots config version is invalid");
  const roots = item.roots.map((root, index) => {
    if (typeof root !== "string" || !root.trim() || /[\u0000\r\n]/.test(root)) throw new Error(`Tela Chat root[${index}] is invalid`);
    const absolute = resolve(root);
    if (!isAbsolute(absolute)) throw new Error(`Tela Chat root[${index}] must be absolute`);
    return absolute;
  });
  return Object.freeze({ version: 1, roots: Object.freeze([...new Set(roots)]) });
}

export function readChatApprovedRootsConfig(path: string): ChatApprovedRootsConfig {
  if (!existsSync(path)) return Object.freeze({ version: 1, roots: Object.freeze([]) });
  return parseChatApprovedRootsConfig(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

export function writeChatApprovedRootsConfig(path: string, config: ChatApprovedRootsConfig): void {
  const normalized = parseChatApprovedRootsConfig(config);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
  renameSync(temporary, path);
}

export function chatApprovedRootsFingerprint(config: ChatApprovedRootsConfig): string {
  return createHash("sha256").update(JSON.stringify([...config.roots].sort())).digest("hex");
}

/** Explicit local approval; never make a user workspace product-owned. */
export function manageChatApprovedRoots(path: string, action: "roots" | "allow-root" | "disallow-root", requested?: string): ChatApprovedRootsConfig {
  const current = readChatApprovedRootsConfig(path);
  if (action === "roots") return current;
  if (!requested || !isAbsolute(requested) || /[\u0000\r\n]/.test(requested)) throw new Error("an absolute folder path is required");
  let root = resolve(requested);
  if (action === "allow-root") {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("approved folder must be a real directory");
    root = realpathSync(root);
  } else if (existsSync(root)) root = realpathSync(root);
  const next: ChatApprovedRootsConfig = {version:1,roots:action === "allow-root" ? [...new Set([...current.roots, root])] : current.roots.filter(value => value !== root)};
  writeChatApprovedRootsConfig(path, next);
  return next;
}
