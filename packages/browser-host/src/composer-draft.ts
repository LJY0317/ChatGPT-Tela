import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ComposerDraftRecord {
  readonly id: string;
  readonly ownerId?: string;
  readonly route: string;
  readonly kind: "mention" | "prompt";
  readonly text: string;
  readonly connectorName?: string;
  readonly createdAt: number;
}

// Private, profile-local recovery data, not a history or a diagnostic log. Keep
// the latest intended mention and prompt per route, including submitted prompts:
// a provider can restore those after a later navigation. Supersede on the next write
// of the same kind, discard a proven pre-send cleanup, and prune on writes.
// Profile removal also removes this directory. No user-authored text is recorded.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 128;
const MAX_BYTES = 16 * 1024 * 1024;
const RECORD_FILE = /^[0-9a-f]{64}-(mention|prompt)\.json$/;

/** Cross-route matching is opt-in: only providers with observed profile-wide
 * prompt restoration may request it. Mentions always remain route-bound. */
export type ComposerDraftRecoveryScope = "route" | "profile-prompts";

export function composerDraftRouteMatches(record: ComposerDraftRecord, route: string,
  scope: ComposerDraftRecoveryScope = "route"): boolean {
  if (record.route === route) return true;
  if (scope !== "profile-prompts" || record.kind !== "prompt") return false;
  // The profile directory is provider-local. Also require the same origin so
  // a record for a different site cannot authorize cleanup.
  try { return new URL(record.route).origin === new URL(route).origin; }
  catch { return false; }
}

// Job ownership spans the whole lease, including accepted sends. This is
// process-local because the profile's existing Electron lock is exclusive.
const draftOwner = new AsyncLocalStorage<string>();
const activeOwners = new Map<string, Set<string>>(); // owner -> proven accepted prompt ids
// Records between begin and finish: typing or send activation is in progress.
// A live foreign preparation or unconfirmed send is never cleanup authority.
// A proven accepted prompt can be restored into another new-chat window while
// the original job is still observing generation.
const preparingRecords = new Set<string>();
export function createComposerDraftOwner() {
  const id = randomUUID();
  activeOwners.set(id, new Set());
  return { run: <T>(action: () => T): T => draftOwner.run(id, action), release: () => activeOwners.delete(id) };
}

export class ComposerDraftStore {
  readonly #ownerId = draftOwner.getStore();
  readonly #memory = new Map<string, ComposerDraftRecord>();
  readonly #active = new Map<string, ComposerDraftRecord>();
  readonly #directory: string | undefined;

  constructor(profileUserDataDir?: string) {
    this.#directory = profileUserDataDir && join(profileUserDataDir, "tela-composer-drafts");
  }

  #key(route: string, kind: ComposerDraftRecord["kind"], ownerId?: string): string {
    return createHash("sha256").update(ownerId ? route + "\0" + ownerId : route).digest("hex") + "-" + kind + ".json";
  }

  #read(route: string, kind: ComposerDraftRecord["kind"], ownerId?: string): ComposerDraftRecord | undefined {
    const key = this.#key(route, kind, ownerId);
    let record: ComposerDraftRecord | undefined;
    if (!this.#directory) record = this.#memory.get(key);
    else {
      try { record = JSON.parse(readFileSync(join(this.#directory, key), "utf8")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }
    if (!record) return undefined;
    if (record.route !== route || record.kind !== kind || record.ownerId !== ownerId || typeof record.id !== "string"
      || typeof record.text !== "string" || !record.text.length || !Number.isFinite(record.createdAt)
      || (record.connectorName !== undefined && typeof record.connectorName !== "string")) {
      throw new Error("Browser composer draft ownership record is invalid");
    }
    return Date.now() - record.createdAt <= MAX_AGE_MS ? record : undefined;
  }

  isAcceptedForeignPrompt(record: ComposerDraftRecord): boolean {
    return record.kind === "prompt" && record.ownerId !== undefined && record.ownerId !== this.#ownerId
      && !preparingRecords.has(record.id) && activeOwners.get(record.ownerId)?.has(record.id) === true;
  }

  pending(route: string, scope: ComposerDraftRecoveryScope = "route",
    restoredNewChatPrompt?: { readonly length: number; readonly fingerprint: string | undefined }): readonly ComposerDraftRecord[] {
    // Never recover another in-flight preparation in this provider.
    if (this.#active.size) return [];
    const all = this.#allRecords();
    const foreignActive = all.filter(record => record.ownerId !== this.#ownerId
      && (preparingRecords.has(record.id) || record.ownerId !== undefined && activeOwners.has(record.ownerId))
      // Only an exact non-empty restored new-chat prompt may use a live
      // foreign owner's accepted receipt. No exception for mentions, saved
      // conversations, partial text, or mere completion of typing/activation.
      && !(scope === "profile-prompts" && new URL(route).pathname === "/"
        && restoredNewChatPrompt && this.isAcceptedForeignPrompt(record)
        && composerDraftRouteMatches(record, route, scope)
        && composerDraftFingerprintMatches(record, restoredNewChatPrompt.length, restoredNewChatPrompt.fingerprint)));
    // An identical inactive draft is not authority to clear another job's
    // text while it is still typing or sending, even on a shared route.
    const records = all.filter(record => !foreignActive.includes(record) && !foreignActive.some(active => active.kind === record.kind
      && active.text === record.text && composerDraftRouteMatches(active, route, scope)));
    const local = records.filter(record => record.route === route)
      .sort((a, b) => a.kind === b.kind ? b.createdAt - a.createdAt : a.kind === "prompt" ? -1 : 1);
    if (scope === "route") return local;
    return [...local, ...records.filter(record => record.route !== route
      && composerDraftRouteMatches(record, route, scope)).sort((a, b) => b.createdAt - a.createdAt)];
  }

  async recover<T>(route: string, clear: (record: ComposerDraftRecord) => Promise<T | undefined>,
    scope: ComposerDraftRecoveryScope = "route",
    restoredNewChatPrompt?: { readonly length: number; readonly fingerprint: string | undefined }): Promise<T | undefined> {
    for (const record of this.pending(route, scope, restoredNewChatPrompt)) {
      const cleared = await clear(record);
      if (cleared !== undefined) return cleared;
    }
    return undefined;
  }

  #allRecords(): readonly ComposerDraftRecord[] {
    const records = this.#directory
      ? (() => {
        try { return readdirSync(this.#directory).filter(name => RECORD_FILE.test(name)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      })().map(name => JSON.parse(readFileSync(join(this.#directory!, name), "utf8")) as ComposerDraftRecord)
      : [...this.#memory.values()];
    return records.flatMap(record => {
      const current = this.#read(record.route, record.kind, record.ownerId);
      return current ? [current] : [];
    });
  }

  #write(record: ComposerDraftRecord): void {
    const key = this.#key(record.route, record.kind, record.ownerId);
    if (!this.#directory) {
      this.#memory.set(key, record);
      const newest = [...this.#memory.entries()].sort((a, b) => b[1].createdAt - a[1].createdAt);
      let bytes = 0;
      for (const [index, [name, value]] of newest.entries()) {
        bytes += Buffer.byteLength(JSON.stringify(value));
        if (name !== key && !(value.ownerId && activeOwners.has(value.ownerId)) && (index >= MAX_RECORDS || bytes > MAX_BYTES || Date.now() - value.createdAt > MAX_AGE_MS)) {
          this.#memory.delete(name);
        }
      }
      return;
    }
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const path = join(this.#directory, key);
    const temporary = path + ".tmp-" + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
    const files = readdirSync(this.#directory).filter(name => RECORD_FILE.test(name))
      .map(name => ({ name, ...(() => {
        const stat = statSync(join(this.#directory!, name));
        const value = JSON.parse(readFileSync(join(this.#directory!, name), "utf8")) as ComposerDraftRecord;
        return { mtime: stat.mtimeMs, bytes: stat.size, active: value.ownerId && activeOwners.has(value.ownerId) };
      })() })).sort((a, b) => b.mtime - a.mtime);
    let bytes = 0;
    for (const [index, file] of files.entries()) {
      bytes += file.bytes;
      if (file.name !== key && !file.active && (index >= MAX_RECORDS || bytes > MAX_BYTES || Date.now() - file.mtime > MAX_AGE_MS)) {
        rmSync(join(this.#directory, file.name), { force: true });
      }
    }
  }

  begin(route: string, kind: ComposerDraftRecord["kind"], text: string, connectorName?: string): ComposerDraftRecord {
    const record = { id: randomUUID(), ...(this.#ownerId ? { ownerId: this.#ownerId } : {}), route, kind, text, ...(connectorName !== undefined ? { connectorName } : {}), createdAt: Date.now() };
    this.#write(record);
    this.#active.set(record.id, record);
    preparingRecords.add(record.id);
    return record;
  }

  // The caller has already proved that this send owns the new conversation
  // route. Do not infer ownership of arbitrary visited conversations.
  bindAcceptedRoute(record: ComposerDraftRecord, route: string): ComposerDraftRecord {
    const markAccepted = () => {
      if (record.kind === "prompt" && new URL(record.route).pathname === "/"
        && record.ownerId !== undefined && record.ownerId === this.#ownerId) {
        activeOwners.get(record.ownerId)?.add(record.id);
      }
    };
    if (route === record.route) { markAccepted(); return record; }
    const existing = this.#read(route, record.kind, record.ownerId);
    if (existing && existing.id !== record.id && existing.createdAt > record.createdAt) return record;
    const bound = { ...record, route };
    if (existing?.id !== record.id) this.#write(bound);
    this.#remove(record);
    markAccepted();
    return bound;
  }

  #remove(record: ComposerDraftRecord): void {
    if (this.#read(record.route, record.kind, record.ownerId)?.id !== record.id) return;
    const key = this.#key(record.route, record.kind, record.ownerId);
    if (this.#directory) rmSync(join(this.#directory, key), { force: true });
    else this.#memory.delete(key);
  }

  finish(record: ComposerDraftRecord, cleared = false): void {
    try { if (cleared) this.#remove(record); }
    finally { this.#active.delete(record.id); preparingRecords.delete(record.id); }
  }
}

export function composerDraftRoute(url: string): string {
  const parsed = new URL(url);
  return parsed.origin + parsed.pathname;
}

/** The only text normalization permitted for ownership: CRLF/CR is represented
 * as LF by HTML textareas and the existing rich-editor readers. Never trim,
 * fold spaces, normalize Unicode, or accept a prefix. */
export function normalizeComposerDraftText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function composerDraftFingerprintMatches(record: ComposerDraftRecord, length: number, fingerprint: string | undefined): boolean {
  const text = normalizeComposerDraftText(record.text);
  return text.length === length && createHash("sha256").update(text).digest("base64url") === fingerprint;
}

export interface TextComposerDraftView {
  readonly route: string;
  readonly text: string;
  readonly editable: boolean;
  readonly focused: boolean;
  readonly connectors?: readonly string[];
  /** Only providers with observed chip-separator rendering opt in. */
  readonly chipSeparator?: boolean;
}

function matchesText(record: ComposerDraftRecord, view: TextComposerDraftView): boolean {
  if (view.route !== record.route || !view.editable) return false;
  const connectors = view.connectors ?? [];
  if (connectors.length > 1 || (connectors.length === 1 && connectors[0] !== record.connectorName)) return false;
  const text = normalizeComposerDraftText(view.text);
  const expected = normalizeComposerDraftText(record.text);
  return text === expected || (view.chipSeparator === true && connectors.length === 1
    && (text.startsWith(" ") || text.startsWith("\u00a0")) && text.slice(1) === expected);
}

/** Use the provider's exact semantic composer observation and focus operation.
 * The second read prevents a changed route/text/focus from authorizing a clear.
 * Never invoke after dispatch; a caller must retain the uncertain send receipt. */
export async function clearOwnedTextDraft<T>(record: ComposerDraftRecord, initial: T,
  view: (snapshot: T) => TextComposerDraftView, read: (focus: boolean) => Promise<T>,
  clear: () => Promise<void>): Promise<T | undefined> {
  const before = view(initial);
  if (before.route !== record.route || !before.editable) return undefined;
  // An already consumed mention or empty editor needs no destructive action.
  if (before.text === "") return initial;
  if (!matchesText(record, before)) return undefined;
  const focused = view(await read(true));
  if (!focused.focused || !matchesText(record, focused)) return undefined;
  await clear();
  const after = await read(false);
  const observed = view(after);
  return observed.route === record.route && observed.editable && observed.text === "" ? after : undefined;
}
