import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  createOwnershipManifest,
  PACKAGED_PAYLOAD_RECEIPT,
  packagedPayloadFingerprint,
  prepareOwnedDirectory,
  prepareProductServiceDirectories,
  acquireProductActivity, releaseProductActivity, productActivityPath,
  resolveProductPaths,
  writeOwnershipManifest,
  withPackagedTransitionOwner,
  packagedUninstallJournalPath,
  type OwnedResource,
} from "@tela/product-lifecycle";
import { runProductUninstall } from "./index";
import { startUninstallCheckpoint, writeUninstallCheckpoint } from "./coordination";

async function binaryFixture(root: string, externalMetadata = false, installId = "install-uninstall-fixture") {
  const home = join(root, "home");
  mkdirSync(home);
  const options = { platform: "linux" as const, home, environment: {} };
  const paths = resolveProductPaths(options);
  const manifest = createOwnershipManifest("1.0.0", new Date("2026-09-29T00:00:00.000Z"), installId);
  writeOwnershipManifest(paths.installManifest, manifest);
  const resource: Extract<OwnedResource, { kind: "directory" }> = Object.freeze({
    kind: "directory",
    id: "product-binaries",
    owner: "product",
    path: paths.binaryRoot,
    dataClass: "binary",
    ...(externalMetadata ? { metadataRoot: join(paths.stateRoot, "install", "application") } : {}),
  });
  await prepareOwnedDirectory({
    manifestPath: paths.installManifest,
    installId: manifest.installId,
    productVersion: manifest.productVersion,
    resource,
  });
  const fingerprint = packagedPayloadFingerprint(resource.path, { target: true });
  writeFileSync(join(resource.metadataRoot ?? resource.path, PACKAGED_PAYLOAD_RECEIPT), JSON.stringify({
    version: 1, installId, resourceId: resource.id, productVersion: manifest.productVersion,
    payloadFingerprint: fingerprint,
  }));
  return { home, paths, options };
}


for (const unknown of [false, true]) test(`binary removal owns external metadata and preserves unknown files (${unknown})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-binary-metadata-uninstall-"));
  try {
    const f = await binaryFixture(root, true), metadata = join(f.paths.stateRoot, "install", "application");
    if (unknown) writeFileSync(join(metadata, "unowned.txt"), "preserve");
    const result = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
    expect(existsSync(f.paths.binaryRoot)).toBe(unknown);
    expect(existsSync(metadata)).toBe(unknown);
    if (unknown) expect(readFileSync(join(metadata, "unowned.txt"), "utf8")).toBe("preserve");
    else expect(result.manifestRemoved).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("uninstall preserves changed packaged bytes and an unrecorded legacy directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-partial-manifest-"));
  try {
    const f = await binaryFixture(root);
    const legacy = join(f.paths.stateRoot, "legacy-browser-data");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "user.txt"), "user data");
    writeFileSync(join(f.paths.binaryRoot, "user-added.txt"), "user data");

    const planned = await runProductUninstall({ mode: "dry-run", removeData: true, ...f.options });
    expect((planned.steps as Array<{ resourceId: string; action: string }>).find(
      step => step.resourceId === "product-binaries")?.action).toBe("preserve");
    const applied = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
    expect(applied).toMatchObject({ applied: true, manifestRemoved: false, preservedCount: 1 });
    expect(readFileSync(join(f.paths.binaryRoot, "user-added.txt"), "utf8")).toBe("user data");
    expect(readFileSync(join(legacy, "user.txt"), "utf8")).toBe("user data");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("uninstall cannot remove binaries or start shutdown under another transition owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-competing-"));
  try {
    const f = await binaryFixture(root);
    await withPackagedTransitionOwner({ paths: f.paths, installId: "install-uninstall-fixture" }, async () => {
      await expect(runProductUninstall({ mode: "apply", removeData: true, ...f.options })).rejects.toThrow("another installer owns");
      expect(existsSync(f.paths.binaryRoot)).toBe(true);
      expect(existsSync(packagedUninstallJournalPath(f.paths))).toBe(false);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("removal resumes only after the OS writer releases, including in the same process", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-resume-owner-"));
  try {
    const f = await binaryFixture(root);
    await withPackagedTransitionOwner({ paths: f.paths, installId: "install-uninstall-fixture" }, async () => {
      startUninstallCheckpoint(f.paths, "install-uninstall-fixture");
      const before = readFileSync(packagedUninstallJournalPath(f.paths));
      await expect(runProductUninstall({ mode: "apply", removeData: true, ...f.options })).rejects.toThrow("another installer owns");
      expect(readFileSync(packagedUninstallJournalPath(f.paths))).toEqual(before);
      expect(existsSync(f.paths.binaryRoot)).toBe(true);
    });
    await expect(runProductUninstall({ mode: "apply", removeData: true, ...f.options })).resolves.toMatchObject({ manifestRemoved: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resumed removal preserves a replaced resource and rejects a foreign checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-resume-replaced-"));
  try {
    const f = await binaryFixture(root);
    await withPackagedTransitionOwner({ paths: f.paths, installId: "install-uninstall-fixture" }, async () => {
      startUninstallCheckpoint(f.paths, "install-uninstall-fixture");
    });
    rmSync(f.paths.binaryRoot, { recursive: true });
    mkdirSync(f.paths.binaryRoot); writeFileSync(join(f.paths.binaryRoot, "user.txt"), "external replacement");
    const checkpoint = JSON.parse(readFileSync(packagedUninstallJournalPath(f.paths), "utf8"));
    writeUninstallCheckpoint(f.paths, { ...checkpoint, installId: "other-install" });
    await expect(runProductUninstall({ mode: "apply", removeData: true, ...f.options })).rejects.toThrow("does not match");
    writeUninstallCheckpoint(f.paths, checkpoint);
    expect(await runProductUninstall({ mode: "apply", removeData: true, ...f.options })).toMatchObject({ preservedCount: 1, manifestRemoved: false });
    expect(readFileSync(join(f.paths.binaryRoot, "user.txt"), "utf8")).toBe("external replacement");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a returned shutdown failure can be resolved without deleting its removal checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-resume-shutdown-"));
  try {
    const f = await binaryFixture(root), runtime = f.paths.serviceRuntime("chat");
    mkdirSync(runtime, { recursive: true });
    const descriptor = join(runtime, "descriptor.json"); writeFileSync(descriptor, "unreadable descriptor");
    expect(await runProductUninstall({ mode: "dry-run", removeData: true, ...f.options }))
      .toMatchObject({ shutdownBlockers: [expect.stringContaining("Tela chat")] });
    const failed = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
    expect(failed.shutdownFailures).toMatchObject([{ owner: "chat" }]);
    expect(existsSync(f.paths.binaryRoot)).toBe(true);
    expect(existsSync(packagedUninstallJournalPath(f.paths))).toBe(true);
    // The service's own repair/stop has now settled its unusable descriptor.
    rmSync(descriptor);
    expect(await runProductUninstall({ mode: "apply", removeData: true, ...f.options })).toMatchObject({ manifestRemoved: true });
    expect(existsSync(packagedUninstallJournalPath(f.paths))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const phase of ["finalizing", "removing"] as const) test(`interrupted uninstall ${phase} completes from current ownership`, async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-interrupted-")), home = join(root, "home"); mkdirSync(home);
  const options = { platform: phase === "removing" ? "darwin" as const : "linux" as const, home, environment: {} }, paths = resolveProductPaths(options);
  const manifest = createOwnershipManifest("fixture"); writeOwnershipManifest(paths.installManifest, manifest);
  for (const path of [join(paths.stateRoot, "install", "service-markers"), join(paths.stateRoot, "services"), join(paths.runtimeRoot, "services")]) {
    mkdirSync(path, { recursive: true });
  }
  const menuId = "io.tela.menu-bar";
  const menuData = paths.macAppLibrary ? [
    join(paths.macAppLibrary, "Caches", menuId, "sparkle-cache"),
    join(paths.macAppLibrary, "Caches", "tela-menu-bar", "Cache.db"),
    join(paths.macAppLibrary, "HTTPStorages", menuId, "http-storage"),
    join(paths.macAppLibrary, "HTTPStorages", `${menuId}.binarycookies`),
    join(paths.macAppLibrary, "Preferences", `${menuId}.plist`),
    join(paths.macAppLibrary, "Preferences", "io.tela.maintenance.plist"),
  ] : [];
  for (const path of menuData) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "Tela menu bar fixture");
  }
  const nativePrefs = join(home, "Library", "Preferences", "com.openai.chat.plist");
  mkdirSync(dirname(nativePrefs), { recursive: true });
  writeFileSync(nativePrefs, "Native settings");
  const child = Bun.spawn([process.execPath, "--eval", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  expect(await child.exited).toBe(0);
  try {
    await withPackagedTransitionOwner({ paths, installId: manifest.installId }, async () => {
      const checkpoint = startUninstallCheckpoint(paths, manifest.installId);
      writeUninstallCheckpoint(paths, { ...checkpoint, phase, ownerPid: child.pid });
    });
    let serviceCalls = 0;
    const invoke = () => runProductUninstall({ mode: "apply", removeData: true, ...options,
      serviceRegistrationRunner: { async run() { serviceCalls++; throw new Error("service actions forbidden"); } } });
    expect(await invoke()).toMatchObject({ manifestRemoved: true,
      ...(phase === "finalizing" ? { resumedMetadataCleanup: true } : {}) });
    expect(existsSync(paths.installManifest)).toBe(false);
    expect(existsSync(join(paths.stateRoot, "install", "coordinator"))).toBe(false);
    expect(existsSync(packagedUninstallJournalPath(paths))).toBe(false);
    expect(existsSync(paths.stateRoot)).toBe(false);
    expect(existsSync(paths.runtimeRoot)).toBe(false);
    if (paths.macAppLibrary) expect(existsSync(dirname(paths.stateRoot))).toBe(false);
    for (const path of menuData) expect(existsSync(path)).toBe(false);
    expect(readFileSync(nativePrefs, "utf8")).toBe("Native settings");
    expect(serviceCalls).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const state of ["live", "unknown-claim"] as const) test(`uninstall finalization preserves ${state} ownership`, async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-live-finalizer-")), home = join(root, "home"); mkdirSync(home);
  const options = { platform: "linux" as const, home, environment: {} }, paths = resolveProductPaths(options);
  const manifest = createOwnershipManifest("fixture"); writeOwnershipManifest(paths.installManifest, manifest);
  const child = Bun.spawn([process.execPath, "--eval", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  expect(await child.exited).toBe(0);
  try {
    await withPackagedTransitionOwner({ paths, installId: manifest.installId }, async () => {
      const checkpoint = startUninstallCheckpoint(paths, manifest.installId);
      writeUninstallCheckpoint(paths, { ...checkpoint, phase: "finalizing", ownerPid: state === "live" ? process.pid : child.pid });
    });
    const claim = `${packagedUninstallJournalPath(paths)}.finalizing`;
    if (state === "unknown-claim") { mkdirSync(claim); writeFileSync(join(claim, "evidence"), "preserve"); }
    await expect(runProductUninstall({ mode: "apply", removeData: true, ...options })).rejects.toThrow(state === "live" ? "still active" : "already claimed");
    if (state === "unknown-claim") expect(readFileSync(join(claim, "evidence"), "utf8")).toBe("preserve");
    expect(existsSync(paths.installManifest)).toBe(true);
    expect(await runProductUninstall({ mode: "dry-run", removeData: true, ...options })).toMatchObject({ status: "uninstall-incomplete", destructiveActions: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("shared product uninstall runtime", () => {
  test("self-removal guard resolves physical aliases before service-manager access", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-alias-"));
    try {
      const fixture = await binaryFixture(root);
      let calls = 0;
      await expect(runProductUninstall({ mode: "apply", removeData: true, ...fixture.options,
        executingBinaryPath: join(realpathSync(fixture.paths.binaryRoot), "tela"),
        serviceRegistrationRunner: { async run() { calls++; throw new Error("service access forbidden"); } },
      })).rejects.toThrow("separately extracted package copy");
      expect(calls).toBe(0);
      expect(existsSync(fixture.paths.binaryRoot)).toBe(true);
      expect(existsSync(fixture.paths.installManifest)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("reports a missing install without creating state", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-missing-"));
    const home = join(root, "home");
    mkdirSync(home);
    try {
      const result = await runProductUninstall({ mode: "dry-run", platform: "linux", home, environment: {} });
      expect(result).toMatchObject({ status: "not-installed-by-manifest", destructiveActions: 0 });
      expect(existsSync(resolveProductPaths({ platform: "linux", home, environment: {} }).installManifest)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dry-run is non-mutating and apply removes an exact marker-owned binary directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-binary-"));
    try {
      const fixture = await binaryFixture(root);
      const dryRun = await runProductUninstall({ mode: "dry-run", ...fixture.options });
      expect(dryRun).toMatchObject({ dryRun: true, removableCount: 1, preservedCount: 0 });
      expect(existsSync(fixture.paths.binaryRoot)).toBe(true);

      const applied = await runProductUninstall({ mode: "apply", removeData: true, ...fixture.options });
      expect(applied).toMatchObject({ applied: true, removedCount: 1, failedCount: 0, manifestRemoved: true });
      expect(existsSync(fixture.paths.binaryRoot)).toBe(false);
      expect(existsSync(fixture.paths.installManifest)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("apply refuses self-removal before mutating an installed binary root", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-self-"));
    try {
      const fixture = await binaryFixture(root);
      const executingBinaryPath = join(fixture.paths.binaryRoot, "tela");
      await expect(runProductUninstall({
        mode: "apply",
        removeData: true,
        executingBinaryPath,
        ...fixture.options,
      })).rejects.toThrow("separately extracted package copy");
      expect(existsSync(fixture.paths.binaryRoot)).toBe(true);
      expect(existsSync(fixture.paths.installManifest)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("uninstall preserves recovery state and ownership manifest when an import is pending", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-import-"));
  try {
    const fixture = await binaryFixture(root);
    await prepareOwnedDirectory({ manifestPath: fixture.paths.installManifest, installId: "install-uninstall-fixture", productVersion: "1.0.0",
      resource: { kind: "directory", id: "chat-state", owner: "chat", dataClass: "state", path: fixture.paths.serviceState("chat") } });
    const journal = join(fixture.paths.serviceState("chat"), "imports-v2", "a".repeat(64));
    mkdirSync(journal, { recursive: true }); writeFileSync(join(journal, "pending.json"), "private recovery record");
    const dry = await runProductUninstall({ mode: "dry-run", removeData: true, ...fixture.options }) as { steps: { resourceId: string; action: string }[] };
    expect(dry.steps.find(step => step.resourceId === "chat-state")?.action).toBe("preserve");
    const applied = await runProductUninstall({ mode: "apply", removeData: true, ...fixture.options });
    expect(applied).toMatchObject({ manifestRemoved: false, fileImportRecoveryPending: true });
    expect(existsSync(join(journal, "pending.json"))).toBe(true);
    expect(existsSync(fixture.paths.installManifest)).toBe(true);
    expect(existsSync(fixture.paths.binaryRoot)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Tela removal preserves optional provider and official profile resources", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-independent-removal-"));
  try {
    const fixture = await binaryFixture(root);
    const external = [join(fixture.home, "PluraDesktop", "launcher"), join(fixture.home, "profiles", "profile2", "fixture-state"), join(fixture.home, "official", "ChatGPT"), join(fixture.home, "official", "config.toml")];
    for (const path of external) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "external-owned-fixture"); }
    let systemCalls = 0;
    const runner = { async run(): Promise<never> { systemCalls++; throw new Error("no OS mutations permitted"); } };
    await runProductUninstall({ mode: "dry-run", removeData: true, ...fixture.options, serviceRegistrationRunner: runner });
    const applied = await runProductUninstall({ mode: "apply", removeData: true, ...fixture.options, serviceRegistrationRunner: runner });
    expect(applied.applied).toBe(true);
    expect(existsSync(fixture.paths.binaryRoot)).toBe(false);
    for (const path of external) expect(readFileSync(path, "utf8")).toBe("external-owned-fixture");
    expect(systemCalls).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("uninstall blocks while a web delegation broker activity is active and proceeds once released", async () => {
  const { acquireProductActivity, productActivityPath, releaseProductActivity } = await import("@tela/product-lifecycle");
  const root = mkdtempSync(join(tmpdir(), "tela-uninstall-web-broker-"));
  try {
    const fixture = await binaryFixture(root);
    const activityPath = productActivityPath(fixture.paths.runtimeRoot, "web-broker", "gemini-1");
    const lease = acquireProductActivity({ path: activityPath, installId: "install-uninstall-fixture", kind: "web-broker", scope: "gemini-1" });
    const dryRun = await runProductUninstall({ mode: "dry-run", removeData: true, ...fixture.options }) as { activityBlockers?: readonly string[] };
    expect(dryRun.activityBlockers).toEqual([expect.stringContaining("Web broker gemini-1")]);
    const blocked = await runProductUninstall({ mode: "apply", removeData: true, ...fixture.options });
    expect(blocked).toMatchObject({
      applied: false,
      status: "uninstall-blocked",
      activityBlockers: [expect.stringContaining("Web broker gemini-1")],
      removedCount: 0,
      destructiveActions: 0,
    });
    expect(existsSync(fixture.paths.binaryRoot)).toBe(true);
    expect(existsSync(fixture.paths.installManifest)).toBe(true);

    releaseProductActivity({ path: activityPath, expected: lease });
    const applied = await runProductUninstall({ mode: "apply", removeData: true, ...fixture.options });
    expect(applied).toMatchObject({ applied: true, removedCount: 1, failedCount: 0, manifestRemoved: true });
    expect(existsSync(fixture.paths.binaryRoot)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("ownership-based service data cleanup and safety preservation", () => {
  async function winChatFixture(root: string, installId = "install-win-chat-fixture") {
    const home = join(root, "home");
    const localAppData = join(home, "AppData", "Local");
    const appData = join(home, "AppData", "Roaming");
    mkdirSync(localAppData, { recursive: true });
    mkdirSync(appData, { recursive: true });
    const options = {
      platform: "win32" as const,
      home,
      environment: { LOCALAPPDATA: localAppData, APPDATA: appData },
    };
    const paths = resolveProductPaths(options);
    const manifest = createOwnershipManifest("1.0.0", new Date("2026-09-29T00:00:00.000Z"), installId);
    writeOwnershipManifest(paths.installManifest, manifest);
    const binaryResource: Extract<OwnedResource, { kind: "directory" }> = Object.freeze({
      kind: "directory",
      id: "product-binaries",
      owner: "product",
      path: paths.binaryRoot,
      dataClass: "binary",
    });
    await prepareOwnedDirectory({
      manifestPath: paths.installManifest,
      installId: manifest.installId,
      productVersion: manifest.productVersion,
      resource: binaryResource,
    });
    const fingerprint = packagedPayloadFingerprint(binaryResource.path, { target: true });
    writeFileSync(join(binaryResource.path, PACKAGED_PAYLOAD_RECEIPT), JSON.stringify({
      version: 1, installId, resourceId: binaryResource.id, productVersion: manifest.productVersion,
      payloadFingerprint: fingerprint,
    }));
    return { home, localAppData, appData, paths, options, manifest };
  }

  test("remove-data cleans owned Windows Chat logs, sqlite state, and empty service directories while keep-data preserves state", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-win-chat-"));
    try {
      const f = await winChatFixture(root);
      await prepareProductServiceDirectories({
        paths: f.paths,
        installId: f.manifest.installId,
        productVersion: f.manifest.productVersion,
        services: ["chat"],
      });
      await prepareOwnedDirectory({
        manifestPath: f.paths.installManifest,
        installId: f.manifest.installId,
        productVersion: f.manifest.productVersion,
        resource: { kind: "directory", id: "product-config", owner: "product", path: f.paths.configRoot, dataClass: "config" },
      });
      const diagnostics = join(f.paths.logsRoot, "chat.diagnostics.jsonl");
      const bugReport = join(f.paths.logsRoot, "diagnostics", "reports", "bug_00000000-0000-4000-8000-000000000001.json");
      const completedDb = join(f.paths.serviceState("chat"), "process-operations-v1.json.completed.sqlite");
      const managedWorktrees = join(f.paths.serviceState("chat"), "managed-worktrees");
      const reviews = join(f.paths.serviceState("chat"), "reviews");
      const approvedRoots = join(f.paths.configRoot, "chat", "approved-roots-v1.json");
      const external = join(f.home, "outside.txt");
      writeFileSync(diagnostics, "{\"event\":\"probe\"}\n");
      mkdirSync(dirname(bugReport), { recursive: true });
      writeFileSync(bugReport, "{\"ref\":\"bug_00000000-0000-4000-8000-000000000001\"}\n");
      writeFileSync(completedDb, "sqlite-fixture");
      mkdirSync(managedWorktrees, { recursive: true });
      mkdirSync(reviews, { recursive: true });
      mkdirSync(dirname(approvedRoots), { recursive: true });
      writeFileSync(approvedRoots, "{\"version\":1,\"roots\":[]}\n");
      writeFileSync(external, "keep-me");

      // Without --remove-data: state, config, and ownership manifest remain preserved.
      const kept = await runProductUninstall({ mode: "apply", removeData: false, ...f.options });
      expect(kept).toMatchObject({ applied: true, failedCount: 0, manifestRemoved: false });
      expect(existsSync(f.paths.binaryRoot)).toBe(false);
      expect(existsSync(f.paths.logsRoot)).toBe(false);
      expect(existsSync(bugReport)).toBe(false);
      expect(existsSync(f.paths.serviceRuntime("chat"))).toBe(false);
      expect(readFileSync(completedDb, "utf8")).toBe("sqlite-fixture");
      expect(existsSync(approvedRoots)).toBe(true);
      expect(existsSync(f.paths.installManifest)).toBe(true);

      // With --remove-data: all owned directories and empty parent roots are removed.
      const removed = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
      expect(removed).toMatchObject({ applied: true, failedCount: 0, preservedCount: 0, manifestRemoved: true });
      expect(existsSync(join(f.localAppData, "Tela"))).toBe(false);
      expect(existsSync(join(f.appData, "Tela"))).toBe(false);
      expect(readFileSync(external, "utf8")).toBe("keep-me");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("remove-data never adopts pre-existing unmarked directories and never recursively deletes unowned root files", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-unmarked-"));
    try {
      const f = await winChatFixture(root);
      mkdirSync(f.paths.logsRoot, { recursive: true });
      const preExistingLog = join(f.paths.logsRoot, "user-external.log");
      writeFileSync(preExistingLog, "pre-existing");
      const unownedRootFile = join(f.localAppData, "Tela", "user-note.txt");
      writeFileSync(unownedRootFile, "do-not-delete");

      const prepared = await prepareProductServiceDirectories({
        paths: f.paths,
        installId: f.manifest.installId,
        productVersion: f.manifest.productVersion,
        services: ["chat"],
      });
      expect(prepared.find(item => item.resource.id === "product-logs")?.state).toBe("external-existing");
      expect(prepared.find(item => item.resource.id === "chat-state")?.state).toBe("created-owned");
      expect(prepared.find(item => item.resource.id === "chat-runtime")?.state).toBe("created-owned");

      const removed = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
      expect(removed).toMatchObject({ applied: true, failedCount: 0, manifestRemoved: true });
      expect(existsSync(f.paths.serviceState("chat"))).toBe(false);
      expect(existsSync(f.paths.serviceRuntime("chat"))).toBe(false);
      expect(readFileSync(preExistingLog, "utf8")).toBe("pre-existing");
      expect(readFileSync(unownedRootFile, "utf8")).toBe("do-not-delete");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("remove-data preserves chat-state when an unregistered worktree or symlink is present", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-uninstall-worktree-symlink-"));
    try {
      const f = await winChatFixture(root);
      await prepareProductServiceDirectories({
        paths: f.paths,
        installId: f.manifest.installId,
        productVersion: f.manifest.productVersion,
        services: ["chat"],
      });
      const untrackedWorktree = join(f.paths.serviceState("chat"), "managed-worktrees", "user-worktree");
      mkdirSync(untrackedWorktree, { recursive: true });
      writeFileSync(join(untrackedWorktree, "draft.txt"), "uncommitted user work");
      const outsideTarget = join(f.home, "target.txt");
      writeFileSync(outsideTarget, "linked-outside");
      const logLink = join(f.paths.logsRoot, "external-link");
      symlinkSync(outsideTarget, logLink);

      const removed = await runProductUninstall({ mode: "apply", removeData: true, ...f.options });
      expect(removed).toMatchObject({ applied: true, failedCount: 0, preservedCount: 2, manifestRemoved: false });
      expect(readFileSync(join(untrackedWorktree, "draft.txt"), "utf8")).toBe("uncommitted user work");
      expect(lstatSync(logLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("linked-outside");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
