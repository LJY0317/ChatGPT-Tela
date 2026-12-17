import { describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProcessCompletionArchive } from "./process-completion-archive";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";

const removeFixture = registerTemporaryFixtureCleanup();

function setup() {
  const root = mkdtempSync(join(tmpdir(), "tela-completion-archive-"));
  const path = join(root, "archive.sqlite");
  const key = "a".repeat(64);
  const archive = new ProcessCompletionArchive(path, key, 3);
  const make = (sessionId: number, state = "exited") => ({
    operationId: randomUUID(), workspaceId: "synthetic-workspace",
    sessionId, state, updatedAt: "2026-01-01T00:00:00.000Z",
  });
  return { root, path, key, archive, make };
}

describe("separate authenticated completion archive", () => {
  test("preserves exact terminal operation identity and rejects changed replay", () => {
    const f = setup();
    try {
      const operation = f.make(41);
      f.archive.save(operation);
      f.archive.save(operation);
      expect(f.archive.count()).toBe(1);
      expect(f.archive.get(operation.operationId)).toEqual(operation);
      expect(f.archive.page("synthetic-workspace", 0, 10)).toEqual([operation]);
      expect(() => f.archive.save({ ...operation, state: "signaled" })).toThrow("changed");
      expect(() => f.archive.save(f.make(42, "unknown"))).toThrow("unresolved");
      f.archive.close();
      const reopened = new ProcessCompletionArchive(f.path, f.key, 3);
      try { expect(reopened.get(operation.operationId)).toEqual(operation); }
      finally { reopened.close(); }
    } finally { removeFixture(f.root); }
  });

  test("refuses silent eviction of recent terminal deduplication evidence", () => {
    const f = setup();
    try {
      for (let i = 1; i <= 3; i++) f.archive.save(f.make(i));
      expect(() => f.archive.save(f.make(4))).toThrow("capacity");
      expect(f.archive.count()).toBe(3);
    } finally { f.archive.close(); removeFixture(f.root); }
  });

  test("atomic bulk promotion publishes all verified identities or none", () => {
    const f = setup();
    try {
      const first = f.make(1), second = f.make(2);
      f.archive.saveMany([first, second]);
      f.archive.saveMany([first, second]);
      expect(f.archive.count()).toBe(2);
      expect(f.archive.getBySessionId(1)).toEqual(first);
      expect(f.archive.getBySessionId(2)).toEqual(second);
      expect(() => f.archive.saveMany([f.make(3), f.make(4)])).toThrow("capacity");
      expect(f.archive.count()).toBe(2);
      expect(() => f.archive.saveMany([first, { ...second, state: "signaled" }]))
        .toThrow("changed");
      expect(f.archive.get(second.operationId)).toEqual(second);
      expect(() => f.archive.saveMany([f.make(3), f.make(4, "unknown")]))
        .toThrow("unresolved");
      expect(f.archive.count()).toBe(2);
    } finally { f.archive.close(); removeFixture(f.root); }
  });

  test("retains old signed rows and nullable columns without indexing or writing Native identifiers", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-completion-archive-legacy-"));
    const path = join(root, "archive.sqlite"), key = "b".repeat(64);
    const legacy = new DatabaseSync(path);
    legacy.exec(`create table completed_operations (
      operation_id text primary key, session_id integer not null unique,
      workspace_id text not null, updated_at text not null,
      scope_fingerprint text, turn_fingerprint text, payload text not null, signature text not null
    );
    create index completed_operations_by_turn on completed_operations(workspace_id, scope_fingerprint, turn_fingerprint, session_id)`);
    const operation = { operationId: randomUUID(), workspaceId: "synthetic-workspace", sessionId: 7,
      state: "exited", updatedAt: "2026-01-01T00:00:00.000Z" };
    const scope = "a".repeat(24), turn = "c".repeat(24);
    const payload = JSON.stringify({ ...operation, scopeFingerprint: scope, turnFingerprint: turn });
    const signature = createHmac("sha256", Buffer.from(key, "hex")).update("tela-chat-completed-v1\0").update(payload).digest("hex");
    legacy.prepare("insert into completed_operations values (?, ?, ?, ?, ?, ?, ?, ?)").run(operation.operationId,
      operation.sessionId, operation.workspaceId, operation.updatedAt, scope, turn, payload, signature);
    legacy.close();
    const archive = new ProcessCompletionArchive(path, key, 3);
    try {
      expect(archive.get(operation.operationId)).toEqual(operation);
      expect(archive.getBySessionId(7)).toEqual(operation);
      expect(archive.page(operation.workspaceId, 0, 10)).toEqual([operation]);
      archive.save(operation); // interrupted hot-to-archive publication: no rewrite
      const next = { ...operation, operationId: randomUUID(), sessionId: 8 };
      const legacyHotRecord = { ...next, scopeFingerprint: scope, turnFingerprint: turn };
      archive.save(legacyHotRecord);
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare("select scope_fingerprint, turn_fingerprint, payload, signature from completed_operations where session_id = 7").get())
          .toMatchObject({ scope_fingerprint: scope, turn_fingerprint: turn, payload, signature });
        expect(db.prepare("select scope_fingerprint, turn_fingerprint, payload from completed_operations where session_id = 8").get())
          .toMatchObject({ scope_fingerprint: null, turn_fingerprint: null, payload: JSON.stringify(next) });
        expect(db.prepare("select name from sqlite_master where name = 'completed_operations_by_turn'").get()).toBeUndefined();
      } finally { db.close(); }
      archive.remove(operation);
      expect(archive.count()).toBe(1);
    } finally { archive.close(); removeFixture(root); }
  });

  test("new archives do not create retired columns", () => {
    const f = setup();
    try {
      const db = new DatabaseSync(f.path);
      try {
        const names = (db.prepare("pragma table_info(completed_operations)").all() as { name: string }[]).map(row => row.name);
        expect(names).not.toContain("scope_fingerprint");
        expect(names).not.toContain("turn_fingerprint");
      } finally { db.close(); }
    } finally { f.archive.close(); removeFixture(f.root); }
  });
});
