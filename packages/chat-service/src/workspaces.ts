import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { workspaceVolume } from "./workspace-volume";

export interface ChatWorkspace {
  readonly id: string;
  readonly kind: "user" | "managed";
  readonly root: string;
  readonly device: string;
  readonly inode: string;
  readonly volume?: string;
  readonly openedAt: string;
}

interface WorkspaceStore {
  readonly version: 1;
  readonly workspaces: readonly ChatWorkspace[];
}

function canonicalDirectory(path: string): string {
  const expanded = path === "~" ? homedir()
    : path.startsWith("~/") || path.startsWith("~\\") ? resolve(homedir(), path.slice(2))
    : path;
  const absolute = resolve(expanded);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`workspace root must be a real directory, not a symlink: ${absolute}`);
  }
  return realpathSync(absolute);
}

function identity(path: string): Pick<ChatWorkspace, "device" | "inode" | "volume"> {
  const stat = statSync(path, { bigint: true });
  const device = stat.dev.toString(), volume = workspaceVolume(path, device);
  return Object.freeze({ device, inode: stat.ino.toString(), ...(volume ? { volume } : {}) });
}

function sameIdentity(saved: ChatWorkspace, current: ReturnType<typeof identity>): boolean {
  return saved.inode === current.inode
    && (saved.volume ? saved.volume === current.volume : saved.device === current.device);
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function parseStore(value: unknown): WorkspaceStore {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Tela Chat workspace store must be an object");
  const item = value as Record<string, unknown>;
  if (item.version !== 1 || !Array.isArray(item.workspaces)) throw new Error("Tela Chat workspace store version is invalid");
  const workspaces = item.workspaces.map((entry, index): ChatWorkspace => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`workspace[${index}] is invalid`);
    const row = entry as Record<string, unknown>;
    const text = (field: string): string => {
      const value = row[field];
      if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) {
        throw new Error(`workspace[${index}].${field} is invalid`);
      }
      return value;
    };
    const root = text("root");
    if (!isAbsolute(root)) throw new Error(`workspace[${index}].root must be absolute`);
    const kind = row.kind === undefined ? "user" : row.kind;
    if (kind !== "user" && kind !== "managed") throw new Error(`workspace[${index}].kind is invalid`);
    return Object.freeze({
      id: text("id"),
      kind,
      root,
      device: text("device"),
      inode: text("inode"),
      ...(row.volume === undefined ? {} : { volume: text("volume") }),
      openedAt: text("openedAt"),
    });
  });
  return Object.freeze({ version: 1, workspaces: Object.freeze(workspaces) });
}

function validateWorkspaceIdentity(workspace: ChatWorkspace, roots: readonly string[]): ChatWorkspace {
  if (!existsSync(workspace.root)) throw new Error("workspace root is no longer available");
  const root = canonicalDirectory(workspace.root);
  if (root !== workspace.root) throw new Error("workspace root identity changed");
  const current = identity(root);
  if (!sameIdentity(workspace, current)) throw new Error("workspace root was replaced since it was opened");
  if (!roots.some(allowed => inside(allowed, root))) {
    throw new Error(workspace.kind === "user"
      ? "workspace root is no longer inside locally approved roots"
      : "managed workspace root is no longer inside Tela-owned roots");
  }
  if (workspace.device !== current.device || workspace.volume !== current.volume) {
    return Object.freeze({ ...workspace, ...current });
  }
  return workspace;
}

export class ChatWorkspaceRegistry {
  #allowedRoots: readonly string[];
  readonly #managedRoots: readonly string[];
  readonly #storePath: string;
  readonly #byId = new Map<string, ChatWorkspace>();
  readonly #removingRoots = new Set<string>();
  readonly #uses = new Map<string, number>();
  readonly #removalGuards = new Set<(workspaceIds: ReadonlySet<string>) => void>();

  /** Durable operation owners provide proof; unknown operations must refuse removal. */
  registerRemovalGuard(guard: (workspaceIds: ReadonlySet<string>) => void): void {
    this.#removalGuards.add(guard);
  }

  /** Reserve before async inspection so execution cannot race destructive cleanup. */
  reserveRemoval(id: string): () => void {
    const workspace = this.#byId.get(id);
    if (!workspace) throw new Error("workspace removal identity is unavailable");
    const root = workspace.root;
    if ([...this.#removingRoots].some(other => inside(other, root) || inside(root, other))) {
      throw new Error("workspace removal is already in progress");
    }
    const ids = new Set([...this.#byId.values()]
      .filter(row => inside(root, row.root) || inside(row.root, root)).map(row => row.id));
    if ([...ids].some(workspaceId => (this.#uses.get(workspaceId) ?? 0) > 0)) {
      throw new Error("workspace has an active asynchronous operation");
    }
    for (const guard of this.#removalGuards) guard(ids);
    this.#removingRoots.add(root);
    return () => { this.#removingRoots.delete(root); };
  }

  /** Keep one admitted operation alive across awaits without background observation. */
  async use<T>(id: string, operation: () => Promise<T>): Promise<T> {
    this.get(id);
    this.#uses.set(id, (this.#uses.get(id) ?? 0) + 1);
    try { return await operation(); }
    finally {
      const count = (this.#uses.get(id) ?? 1) - 1;
      if (count === 0) this.#uses.delete(id); else this.#uses.set(id, count);
    }
  }

  constructor(input: {
    readonly allowedRoots: readonly string[];
    readonly managedRoots?: readonly string[];
    readonly createManagedRoots?: boolean;
    readonly storePath: string;
  }) {
    this.#allowedRoots = Object.freeze(input.allowedRoots.map(canonicalDirectory));
    this.#managedRoots = Object.freeze((input.managedRoots ?? []).filter(root =>
      input.createManagedRoots !== false || existsSync(root)).map(root => {
      const absolute = resolve(root);
      if (input.createManagedRoots !== false) mkdirSync(absolute, { recursive: true, mode: 0o700 });
      return canonicalDirectory(absolute);
    }));
    this.#storePath = resolve(input.storePath);
    if (existsSync(this.#storePath)) {
      const store = parseStore(JSON.parse(readFileSync(this.#storePath, "utf8")) as unknown);
      for (const workspace of store.workspaces) this.#byId.set(workspace.id, workspace);
    }
  }

  get hasApprovedRoots(): boolean { return this.#allowedRoots.length > 0; }

  /** Change admission without rebuilding any workspace or operation owner. */
  applyApprovedRoots(roots: readonly string[]): void {
    const next = Object.freeze(roots.map(canonicalDirectory));
    const affected = new Set([...this.#byId.values()]
      .filter(row => row.kind === "managed" ? next.length === 0
        : this.#allowedRoots.some(root => inside(root, row.root)) && !next.some(root => inside(root, row.root)))
      .map(row => row.id));
    if ([...affected].some(id => this.#uses.has(id))) throw Error("workspace has an active asynchronous operation");
    if (affected.size > 0) for (const guard of this.#removalGuards) guard(affected);
    this.#allowedRoots = next;
  }

  #save(): void {
    mkdirSync(dirname(this.#storePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.#storePath}.tmp-${process.pid}`;
    const store: WorkspaceStore = { version: 1, workspaces: Object.freeze([...this.#byId.values()]) };
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
    renameSync(temporary, this.#storePath);
  }

  open(path: string): ChatWorkspace {
    return this.#open(path, "user");
  }

  openManaged(path: string): ChatWorkspace {
    if (this.#managedRoots.length === 0) throw new Error("Tela Chat managed workspace roots are not configured");
    return this.#open(path, "managed");
  }

  #open(path: string, kind: "user" | "managed"): ChatWorkspace {
    if (typeof path !== "string" || !path.trim() || /[\u0000\r\n]/.test(path)) throw new Error("workspace path is invalid");
    const root = canonicalDirectory(path);
    if ([...this.#removingRoots].some(removing => inside(removing, root) || inside(root, removing))) {
      throw new Error("workspace removal is in progress");
    }
    const roots = kind === "user" ? this.#allowedRoots : this.#managedRoots;
    if (!roots.some(allowed => inside(allowed, root))) {
      throw new Error(kind === "user"
        ? "workspace path is outside locally approved roots"
        : "managed workspace path is outside Tela-owned roots");
    }
    const currentIdentity = identity(root);
    for (const existing of this.#byId.values()) {
      if (existing.kind === kind && existing.root === root
        && sameIdentity(existing, currentIdentity)) {
        const refreshed = this.get(existing.id);
        if (refreshed !== existing) {
          this.#byId.set(existing.id, refreshed);
          try { this.#save(); }
          catch (error) { this.#byId.set(existing.id, existing); throw error; }
        }
        return refreshed;
      }
    }
    const workspace = Object.freeze({
      id: `chatws_${randomUUID()}`,
      kind,
      root,
      ...currentIdentity,
      openedAt: new Date().toISOString(),
    });
    this.#byId.set(workspace.id, workspace);
    try {
      this.#save();
    } catch (error) {
      this.#byId.delete(workspace.id);
      throw error;
    }
    return workspace;
  }

  get(id: string): ChatWorkspace {
    const workspace = this.#byId.get(id);
    if (!workspace) throw new Error(`unknown Tela Chat workspace: ${id}`);
    if ([...this.#removingRoots].some(root => inside(root, workspace.root) || inside(workspace.root, root))) {
      throw new Error("workspace removal is in progress");
    }
    // Native file helpers need the current device/inode. A worker reading this
    // registry must not rewrite it; only explicit open persists identity updates.
    return validateWorkspaceIdentity(workspace, workspace.kind === "user" ? this.#allowedRoots : this.#managedRoots);
  }

  /** Display only: the folder may no longer exist or be approved. */
  recordedName(id: string): string | undefined {
    return this.#byId.get(id)?.root.split(/[\\/]/).filter(Boolean).at(-1);
  }

  list(): readonly ChatWorkspace[] {
    return Object.freeze([...this.#byId.values()].map(workspace => this.get(workspace.id)));
  }

  forget(id: string, expectedKind?: "user" | "managed"): void {
    const workspace = this.#byId.get(id);
    if (!workspace) return;
    if (expectedKind && workspace.kind !== expectedKind) {
      throw new Error(`refusing to forget a ${workspace.kind} workspace through ${expectedKind} cleanup`);
    }
    this.#byId.delete(id);
    try {
      this.#save();
    } catch (error) {
      this.#byId.set(id, workspace);
      throw error;
    }
  }
}
