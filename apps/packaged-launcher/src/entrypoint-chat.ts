import { reportCliError } from "./cli-error";

// A separate compilation root: no Work/Codex daemon, full CLI or profile
// runtime entrypoint. Share the Chat engine, service and lifecycle handlers.
async function main() {
  const command = process.argv[2];
  if (command === "--tela-operation-owner-v1") {
    await import("../../chat-daemon/src/main");
    return;
  }
  if (command === "--tela-daemon") {
    const service = process.argv[3];
    if (service !== "chat" && service !== "gateway") throw Error("service is not included in Tela Chat");
    process.argv.splice(2, 2);
    const { launchDaemon } = await import("./daemon-entry");
    // The compiled edition is authoritative even when a copied lifecycle
    // executable has no adjacent manifest. Never mount a Native bridge.
    process.env.TELA_PRODUCT_EDITION = "chat";
    if (service === "chat") await launchDaemon("chat", () => import("../../chat-daemon/src/main"));
    else await launchDaemon("gateway", () => import("../../gateway-daemon/src/main"));
    return;
  }
  if (command === "local-mcp") {
    const { runLocalMcpCommand } = await import("./local-mcp-command");
    await runLocalMcpCommand(process.argv.slice(3));
    return;
  }
  const { runSharedPackagedCommand } = await import("./shared-cli");
  await runSharedPackagedCommand(process.argv.slice(2), "chat");
}
void main().catch(error => { process.exitCode = reportCliError(error); });
