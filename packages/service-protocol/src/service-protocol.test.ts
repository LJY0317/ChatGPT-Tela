import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readServiceRuntimeDescriptor, writeServiceRuntimeDescriptor, removeServiceRuntimeDescriptor } from "./index";
import { parseServiceRuntimeDescriptor, parseServiceStatus } from "./index";

describe("private service protocol", () => {
  test("descriptor cleanup belongs to the exact publishing service, not a replacement", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-descriptor-owner-"));
    const path = join(root, "descriptor.json");
    const owner = { version: 1, service: "chat", instanceId: "old-chat", installId: "install-1",
      pid: 123, endpoint: "http://127.0.0.1:32001/", bearerToken: "x".repeat(48),
      startedAt: "2026-10-30T00:00:00Z" } as const;
    try {
      for (const change of [{ instanceId: "new-chat" }, { pid: 456 }, { installId: "install-2" }]) {
        const replacement = { ...owner, ...change };
        writeServiceRuntimeDescriptor(path, replacement);
        removeServiceRuntimeDescriptor(path, owner);
        expect(readServiceRuntimeDescriptor(path)).toEqual(replacement);
      }
      writeServiceRuntimeDescriptor(path, owner);
      removeServiceRuntimeDescriptor(path, owner);
      expect(readServiceRuntimeDescriptor(path)).toBeUndefined();
      expect(() => removeServiceRuntimeDescriptor(path, owner)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });


  test("accepts only loopback runtime descriptors with strong local bearer tokens", () => {
    const descriptor = parseServiceRuntimeDescriptor({
      version: 1,
      service: "chat",
      instanceId: "chat-instance-1",
      installId: "install-1",
      pid: 123,
      endpoint: "http://127.0.0.1:32001/",
      bearerToken: "x".repeat(48),
      startedAt: "2026-09-27T00:00:00.000Z",
    });
    expect(descriptor.service).toBe("chat");
    expect(() => parseServiceRuntimeDescriptor({ ...descriptor, endpoint: "https://example.com/" })).toThrow("loopback");
  });

  test("service health is independent of product/public tool naming", () => {
    const ready = { contractVersion: 1, service: "chat", instanceId: "chat-1", state: "ready", shutdownReadiness: "blocked" } as const;
    expect(parseServiceStatus(ready)).toEqual(ready);
    expect(() => parseServiceStatus({ ...ready, shutdownReadiness: false })).toThrow();
    expect(parseServiceStatus({
      contractVersion: 1,
      service: "chat",
      instanceId: "codex-1",
      state: "degraded",
      detail: "browser profile unavailable",
    })).toEqual({
      contractVersion: 1,
      service: "chat",
      instanceId: "codex-1",
      state: "degraded",
      detail: "browser profile unavailable",
    });
  });
});
