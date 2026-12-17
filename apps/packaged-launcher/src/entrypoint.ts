// One embedded Bun runtime; each invocation loads only its selected process entrypoint.
if (process.argv[2] === "--tela-open-at-login") {
  // LaunchServices, not the one-shot launchd agent, owns the menu UI lifetime.
  if (process.platform !== "darwin" || process.argv.length !== 3) throw Error("invalid menu login agent");
  const { dirname } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const root = dirname(dirname(dirname(realpathSync(process.execPath))));
  if (!root.endsWith(".app")) throw Error("menu login agent requires the application bundle");
  execFileSync("/usr/bin/open", ["-g", "-a", root], { cwd: root, stdio: "pipe" });
} else if (process.argv[2] === "--tela-operation-owner-v1") {
  await import("../../chat-daemon/src/main");
} else if (process.argv[2] === "--tela-daemon") {
  const service = process.argv[3];
  process.argv.splice(2, 2);
  const { launchDaemon } = await import("./daemon-entry");
  if (service === "gateway") {
    const { readPackagedProductManifest, packagedProductManifestPath } = await import("@tela/product-lifecycle");
    const { existsSync } = await import("node:fs");
    const { payloadRootForLauncherExecutable } = await import("./runtime");
    // Internal daemon entrypoints are also bounded by the packaged edition.
    const root = payloadRootForLauncherExecutable();
    if (existsSync(packagedProductManifestPath(root))) {
      const manifest = readPackagedProductManifest(root);
      if (!manifest.services[service]) throw Error("service is not included in this package edition");
      process.env.TELA_PRODUCT_EDITION = manifest.edition ?? "full";
    }
  }
  switch (service) {
    case "gateway": await launchDaemon("gateway", () => import("../../gateway-daemon/src/main")); break;
    case "chat": await launchDaemon("chat", () => import("../../chat-daemon/src/main")); break;
    default: throw new Error("packaged daemon must be gateway or chat");
  }
} else if (process.argv[2] === "local-mcp") {
  const { reportCliError } = await import("./cli-error");
  const { runLocalMcpCommand } = await import("./local-mcp-command");
  try {
    await runLocalMcpCommand(process.argv.slice(3));
  } catch (error) {
    process.exitCode = reportCliError(error);
  }
} else {
  await import("./main");
}

export {};
