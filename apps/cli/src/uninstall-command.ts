import { CliRefusalError } from "@tela/core";
import { runProductUninstall, type ProductUninstallOptions } from "@tela/product-uninstall";

/** Keep source and installed uninstall parsing, receipts and exit status identical. */
export async function runUninstallCli(args: readonly string[], options: Omit<ProductUninstallOptions, "mode" | "removeData"> = {},
  uninstall = runProductUninstall): Promise<void> {
  const allowed = new Set(["uninstall", "--dry-run", "--apply", "--remove-data"]);
  const unknown = args.find(argument => !allowed.has(argument));
  if (unknown) throw new CliRefusalError(`unknown uninstall argument: ${unknown}`);
  const apply = args.includes("--apply"), dryRun = args.includes("--dry-run");
  if (apply === dryRun || new Set(args).size !== args.length) throw new CliRefusalError("uninstall requires exactly one of --dry-run or --apply; each option may appear once");
  const removeData = args.includes("--remove-data");
  const result = await uninstall({ ...options, mode: apply ? "apply" : "dry-run", removeData,
    ...(apply ? { executingBinaryPath: options.executingBinaryPath ?? process.execPath } : {}) });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (result.status === "uninstall-blocked" || result.status === "uninstall-incomplete"
    || result.applied === false || Number(result.failedCount ?? 0) > 0
    || (apply && removeData && result.manifestRemoved === false)) process.exitCode = 1;
}
