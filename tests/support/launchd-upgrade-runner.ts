import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import type { ServiceRegistrationCommandRunner, ServiceRegistrationCommandResult } from "@tela/product-lifecycle";

export class LaunchdUpgradeRunner implements ServiceRegistrationCommandRunner {
  readonly jobs = new Map<string, { path: string; running: boolean; bundled?: boolean }>();
  readonly calls: string[] = [];
  failBootstrapOnce = false;
  failAfterBootstrapOnce = false;
  failBundledRegistrationOnce = false;
  staleBundledStatusOnce = false;
  failBundledRemovalOnce = false;
  approvalRequired = false;
  onOpen?: () => void;
  async run(command: string, args: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    if (command.endsWith("/Contents/MacOS/tela-menu-bar") && args[0] === "--tela-background-registration") {
      this.calls.push(args.join(" "));
      const action = args[1]!, plist = args[2]!, label = basename(plist, ".plist");
      const path = join(dirname(dirname(command)), "Library", "LaunchAgents", plist);
      if (!existsSync(path) && !(action === "unregister" && this.jobs.has(label))) throw Error("missing sealed fixture definition");
      if (action === "status") {
        if (this.staleBundledStatusOnce) {
          this.staleBundledStatusOnce = false;
          return { exitCode: 0, stdout: "enabled", stderr: "" };
        }
        return { exitCode: 0, stdout: this.approvalRequired ? "requiresApproval" : this.jobs.has(label) ? "enabled" : "notRegistered", stderr: "" };
      }
      if (action === "register") {
        if (this.approvalRequired) return { exitCode: 0, stdout: "requiresApproval", stderr: "" };
        if (this.failBundledRegistrationOnce) {
          this.failBundledRegistrationOnce = false;
          return { exitCode: 1, stdout: "", stderr: JSON.stringify({ error_domain: "SMAppServiceErrorDomain", error_code: 22,
            phase: "service_management", status_before: "notRegistered", status_after: "notRegistered", localizedDescription: "fixture private detail" }) };
        }
        if (this.jobs.has(label)) throw Error("registration label already occupied");
        this.jobs.set(label, { path, running: false, bundled: true });
        return { exitCode: 0, stdout: "enabled", stderr: "" };
      }
      if (action === "unregister" || action === "unload") {
        if (this.failBundledRemovalOnce) {
          this.failBundledRemovalOnce = false;
          return { exitCode: 1, stdout: "", stderr: "interrupted removal" };
        }
        this.jobs.delete(label);
        return { exitCode: 0, stdout: "notRegistered", stderr: "" };
      }
      throw Error("unexpected fixture background action");
    }
    if (command === "/usr/bin/open") {
      this.calls.push(args.join(" "));
      this.onOpen?.();
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command !== "/bin/launchctl") throw Error(`unexpected command: ${command}`);
    this.calls.push(args.join(" "));
    const target = args.at(-1)!;
    if (args[0] === "bootstrap") {
      if (this.failBootstrapOnce) { this.failBootstrapOnce = false; return { exitCode: 1, stdout: "", stderr: "interrupted reload" }; }
      const label = basename(target, ".plist");
      this.jobs.set(label, { path: target, running: false });
      if (this.failAfterBootstrapOnce) {
        this.failAfterBootstrapOnce = false;
        throw Error("bootstrap acknowledged before journal write");
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const label = target.split("/").at(-1)!;
    const job = this.jobs.get(label);
    if (args[0] === "print") return job
      ? { exitCode: 0, stdout: "job = {\n" + (job.bundled
          ? " path = (submitted by smd.349)\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = io.tela.menu-bar\n program identifier = Contents/MacOS/tela (mode: 2)\n"
          : " path = " + job.path + "\n") + " state = " + (job.running ? "running" : "not running") + "\n}\n", stderr: "" }
      : { exitCode: 113, stdout: "", stderr: "not loaded" };
    if (args[0] === "bootout") {
      this.jobs.delete(label);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "kickstart" && job) {
      job.running = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw Error(`unexpected launchctl arguments: ${args.join(" ")}`);
  }
}
