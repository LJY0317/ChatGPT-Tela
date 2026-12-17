import { CliRefusalError } from "@tela/core";
import { parseLocalChatPermissionMode, type LocalChatPermissionMode } from "@tela/service-protocol";

export async function runLocalMcpCommand(args: readonly string[]): Promise<void> {
  const autoStart = args.includes("--auto-start");
  if (autoStart) {
    if (args.filter(arg => arg === "--auto-start").length !== 1
      || (args[0] !== "--auto-start" && args[0] !== "config" && args[0] !== "--permission")) {
      throw new CliRefusalError("Use --auto-start with local-mcp or local-mcp config");
    }
    args = args.filter(arg => arg !== "--auto-start");
  }
  let permissionMode: LocalChatPermissionMode | undefined;
  const permissionIndex = args.indexOf("--permission");
  if (permissionIndex !== -1) {
    if (permissionIndex !== args.length - 2 || permissionIndex > 1
      || permissionIndex === 1 && !["config", "doctor", "probe"].includes(args[0]!)) {
      throw new CliRefusalError("Use --permission MODE with local-mcp, config, doctor or probe");
    }
    permissionMode = parseLocalChatPermissionMode(args[permissionIndex + 1]);
    args = args.slice(0, permissionIndex);
  }
  if (autoStart && args.length > 0 && !(args.length === 1 && args[0] === "config")) {
    throw new CliRefusalError("Use --auto-start with local-mcp or local-mcp config");
  }
  if (args.length === 0) {
    const { serveDeviceLocalChatStdio } = await import("../../local-mcp/src/main");
    if (autoStart) {
      const { startLocalMcpChat, LocalMcpStartError } = await import("./services");
      const { payloadRootForLauncherExecutable } = await import("./runtime");
      try {
        await startLocalMcpChat({ payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath });
      } catch (error) {
        const failure = error instanceof LocalMcpStartError ? error
          : new LocalMcpStartError("ownership_unverified", "Installed Chat ownership could not be verified.");
        process.stderr.write(JSON.stringify({ code: failure.code, message: failure.message }) + "\n");
        process.exitCode = 1;
        return;
      }
    }
    await serveDeviceLocalChatStdio(undefined, permissionMode, autoStart);
  } else if (args[0] === "package" && args.length === 2) {
    const { mkdirSync } = await import("node:fs");
    const { prepareLocalChatPlugin } = await import("../../local-mcp/src/plugin-package");
    // The explicit output directory must be new; do not overwrite a user's existing catalog or README.
    mkdirSync(args[1]!);
    const { mcpDisplayNames, readProductPreferences } = await import("@tela/product-config");
    process.stdout.write(JSON.stringify(prepareLocalChatPlugin(args[1]!, process.execPath, mcpDisplayNames(readProductPreferences()).local)) + "\n");
  } else if ((args[0] === "config" || args[0] === "doctor" || args[0] === "probe") && args.length === 1) {
    const { localMcpClientConfig, diagnoseLocalMcp, verifyLocalMcpProtocol, localMcpNextAction } = await import("./local-mcp-setup");
    const { payloadRootForLauncherExecutable } = await import("./runtime");
    const input = { payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath,
      ...(permissionMode === undefined ? {} : { permissionMode }), autoStart };
    if (args[0] === "config") {
      process.stdout.write(JSON.stringify(localMcpClientConfig(input), null, 2) + "\n");
    } else {
      const result = args[0] === "doctor" ? await diagnoseLocalMcp(input) : await verifyLocalMcpProtocol(input);
      const nextAction = "readiness" in result ? localMcpNextAction(result.readiness, result) : localMcpNextAction(result);
      process.stdout.write(JSON.stringify({ ...result, ...(nextAction ? { nextAction } : {}) }, null, 2) + "\n");
    }
  } else if (args[0] === "status" && args.length === 1) {
    const { readLocalPluginStatus } = await import("./local-plugin");
    process.stdout.write(JSON.stringify(await readLocalPluginStatus({ launcherExecutablePath: process.execPath })) + "\n");
  } else if (args[0] === "register" && args.length === 1) {
    const { join } = await import("node:path");
    const { homedir } = await import("node:os");
    const { resolveProductPaths } = await import("@tela/product-lifecycle");
    const { registerDeviceLocalChatPlugin } = await import("../../local-mcp/src/main");
    const result = await registerDeviceLocalChatPlugin({ paths: resolveProductPaths(), launcherExecutablePath: process.execPath,
      marketplacePath: join(homedir(), ".agents", "plugins", "marketplace.json") });
    // Preparing the source is independent of host installation. Do not wait for
    // Desktop processes or invoke the native plugin manager here.
    const { mcpDisplayNames, readProductPreferences } = await import("@tela/product-config");
    const displayName = mcpDisplayNames(readProductPreferences()).local;
    process.stdout.write(JSON.stringify({ result, displayName, hostInstallation: "not-checked",
      next: result === "preserved-user-change" ? "Resolve the customized local plugin or marketplace entry first."
        : "Restart ChatGPT Desktop, then install or update the plugin in Plugins Directory." }, null, 2) + "\n");
    if (result === "preserved-user-change") process.exitCode = 1;
  } else throw new CliRefusalError("usage: tela local-mcp [config] [--permission full|files|read-only] [--auto-start], or local-mcp [doctor|probe|package <destination>|register|status]");
}
