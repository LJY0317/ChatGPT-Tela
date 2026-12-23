import { CliRefusalError, readTelaEnv } from "@tela/core";
import { mcpDisplayNames, readProductPreferences, writeProductPreferences } from "@tela/product-config";
import { runUninstallCli } from "../../cli/src/uninstall-command";
import { BUG_USAGE, runBugCli } from "../../cli/src/bug-command";
import { PRODUCT_BRAND } from "@tela/core";
import { payloadRootForLauncherExecutable, preparePackagedServiceLaunch, runPackagedServiceLauncher, runPackagedChatControlCenter } from "./runtime";
import { parsePackagedLifecycleCommand, runPackagedLifecycleCommand } from "./lifecycle";
import { runIndependentLifecycleProcess } from "./lifecycle-process";
import { readPackagedProductManifest } from "@tela/product-lifecycle";
import { runProductUninstall } from "@tela/product-uninstall";
import { readConfigurationInput, runPackagedBootstrapCommand } from "./bootstrap";
import { runPackagedChatCommand } from "./chat";
import { runPackagedRemoteMcpCommand, remoteMcpCliOutput } from "./remote-mcp";
import { runPackagedServicesCommand } from "./services";
import { runPackagedDiagnosticsCommand } from "./diagnostics";
import { runMaintenanceCommand } from "./maintenance";

function serviceFromArguments(arguments_: readonly string[]): "gateway" | "chat" {
  if (arguments_.length !== 2 || arguments_[0] !== "service") {
    throw new CliRefusalError("usage: tela service <gateway|chat>");
  }
  const service = arguments_[1];
  if (!(service === "gateway" || service === "chat")) {
    throw new CliRefusalError("packaged launcher service must be gateway or chat");
  }
  return service;
}

const CHAT_ONLY_USAGE = `${PRODUCT_BRAND.chat} — local and optional remote MCP

Usage:
  tela install (--dry-run | --apply) [--payload <package-directory>]
  tela repair (--dry-run | --apply) [--payload <package-directory>]
  tela upgrade (--dry-run | --apply) [--payload <package-directory>]
  tela cancel-upgrade (--dry-run | --apply) --payload <source-package-directory>
  tela uninstall (--dry-run | --apply) [--remove-data]
  tela services <start|stop> [chat|gateway]
  tela services restart <chat|gateway>
  tela control-center [quit] (macOS)
  tela chat <roots|apply-roots>
  tela chat <allow-root|disallow-root> --path <folder>
  tela local-mcp [config|doctor|probe] [--permission full|files|read-only]
  tela local-mcp [config] --auto-start [--permission full|files|read-only]
  tela local-mcp [package <destination>|register|status]
  tela mcp-names [device <auto|none|name>|local-suffix <true|false>]
  tela --version
  tela bootstrap-status
  tela remote-mcp <status|disable>
  tela remote-mcp enable [--allow-unauthenticated-development]
  tela configure --file <product-config.json>
  tela configure --stdin [--if-missing]
  tela diagnostics [list|decisions|inspect|record|activity|capture]
  tela ${BUG_USAGE}

Local Chat and optional remote Gateway are included. Remote is off by default.
No Web delegation or Electron. The macOS Control Center opens only on demand.
`;

// Both editions use this exact command implementation. The Chat build can
// enforce its edition independently of the presence of a package manifest.
export async function runSharedPackagedCommand(args: readonly string[], edition: "chat" | "full", handlers: {
  bootstrap?: (args: Parameters<typeof runPackagedBootstrapCommand>[0], options: Parameters<typeof runPackagedBootstrapCommand>[1]) => Promise<unknown>;
  maintenance?: typeof runMaintenanceCommand;
  uninstall?: typeof runProductUninstall;
  web?: (args: readonly string[]) => Promise<void>;
  agent?: (args: readonly string[]) => Promise<void>;
  bug?: (args: readonly string[], edition: "chat" | "full") => Promise<void>;
} = {}): Promise<boolean> {
  const command = args[0];
  if (args.length === 1 && ["--version", "-v", "version"].includes(command!)) {
    const { productVersion } = readPackagedProductManifest(payloadRootForLauncherExecutable());
    process.stdout.write(`${edition === "chat" ? PRODUCT_BRAND.chat : PRODUCT_BRAND.name} ${productVersion}\n`);
    return true;
  }
  if (edition === "chat") {
    if (!args.length || args.length === 1 && ["--help", "-h"].includes(command!)) {
      process.stdout.write(CHAT_ONLY_USAGE);
      return true;
    }
    if (!["install", "repair", "upgrade", "cancel-upgrade", "uninstall", "services", "chat", "service", "bootstrap-status", "remote-mcp", "mcp-names", "diagnostics", "bug", "configure", "maintenance", "control-center"].includes(command!)
      || command === "service" && args[1] !== "chat" && args[1] !== "gateway") throw new CliRefusalError(`command is not included in ${PRODUCT_BRAND.chat}`);
  }
  if (command === "web" && edition === "full" && handlers.web) {
    await handlers.web(args.slice(1));
    return true;
  }
  if (command === "agent" && edition === "full" && handlers.agent) {
    await handlers.agent(args.slice(1));
    return true;
  }
  if (command === "control-center" && edition === "chat") {
    await runPackagedChatControlCenter(args.slice(1), { payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath });
    return true;
  }
  const lifecycleApply = ["install", "repair", "upgrade", "cancel-upgrade"].includes(command ?? "")
    && parsePackagedLifecycleCommand(args).mode === "apply";
  if ((lifecycleApply || command === "maintenance" && args[1] === "apply")
      && readTelaEnv(process.env, "LIFECYCLE_WORKER") !== "1") {
    const result = await runIndependentLifecycleProcess({ executable: process.execPath,
      arguments: lifecycleApply && !args.includes("--payload")
        ? [...args, "--payload", payloadRootForLauncherExecutable()] : args,
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.code;
    return true;
  }
  if (args[0] === "diagnostics") {
    process.stdout.write(`${JSON.stringify(runPackagedDiagnosticsCommand(args), null, 2)}\n`);
    return true;
  }
  if (args[0] === "bug") {
    if (handlers.bug) {
      await handlers.bug(args.slice(1), edition);
    } else {
      await runBugCli(args.slice(1), { edition, payloadRoot: payloadRootForLauncherExecutable() });
    }
    return true;
  }
  if (command === "mcp-names") {
    const current = readProductPreferences();
    const [sub, ...values] = args.slice(1);
    if (sub === "device" && values.length) {
      const name = values.join(" ").trim();
      if (!name) throw new CliRefusalError("MCP device name cannot be blank");
      const { mcpDeviceName, ...rest } = current;
      writeProductPreferences(name === "auto" ? rest : { ...rest, mcpDeviceName: name === "none" ? "" : name });
    } else if (sub === "local-suffix" && values.length === 1 && ["true", "false"].includes(values[0]!)) {
      writeProductPreferences({ ...current, mcpLocalDeviceSuffix: values[0] === "true" });
    } else if (sub !== undefined) {
      throw new CliRefusalError("usage: tela mcp-names [device <auto|none|name>|local-suffix <true|false>]");
    }
    process.stdout.write(JSON.stringify(mcpDisplayNames(readProductPreferences()), null, 2) + "\n");
    return true;
  }
  if (args[0] === "remote-mcp") {
    const result = await runPackagedRemoteMcpCommand(args, { payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath });
    process.stdout.write(JSON.stringify(remoteMcpCliOutput(args[1]!, result)) + "\n");
    return true;
  }
  if (args[0] === "chat") {
    const result = await runPackagedChatCommand(args, {payloadRoot:payloadRootForLauncherExecutable(),launcherExecutablePath:process.execPath});
    const nextAction = result.applied || args[1] === "roots" ? undefined : args[1] === "apply-roots"
      ? { command: "tela local-mcp doctor", note: "Saved folder policy is not confirmed in Chat. Check readiness before retrying the apply." }
      : { command: "tela chat apply-roots", note: "Folder access is saved but not confirmed in the running Chat service. Apply the saved settings before relying on the change." };
    process.stdout.write(`${JSON.stringify({ ...result, ...(nextAction ? { nextAction } : {}) })}\n`);
    return true;
  }
  if (args[0] === "maintenance") {
    const result = await (handlers.maintenance ?? runMaintenanceCommand)(args, { executingBinaryPath: process.execPath });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return true;
  }
  if (args[0] === "install" || args[0] === "repair" || args[0] === "upgrade" || args[0] === "cancel-upgrade") {
    const result = await runPackagedLifecycleCommand(args, {
      defaultPayloadRoot: payloadRootForLauncherExecutable(),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return true;
  }
  if (args[0] === "configure" || args[0] === "bootstrap-status") {
    const result = await (handlers.bootstrap ?? runPackagedBootstrapCommand)(args, {
      payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath,
      ...(args[0] === "configure" && args[1] === "--stdin"
        ? { configurationInput: await readConfigurationInput(process.stdin) } : {}),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return true;
  }
  if (args[0] === "services") {
    const result = await runPackagedServicesCommand(args, {
      payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.success) process.exitCode = 1;
    return true;
  }
  if (args[0] === "uninstall") {
    await runUninstallCli(args, {}, handlers.uninstall);
    return true;
  }
  if (command === "service") {
    process.exitCode = await runPackagedServiceLauncher({ launch: await preparePackagedServiceLaunch({
      service: serviceFromArguments(args), payloadRoot: payloadRootForLauncherExecutable(),
      launcherExecutablePath: process.execPath,
    }) });
    return true;
  }
  return false;
}
