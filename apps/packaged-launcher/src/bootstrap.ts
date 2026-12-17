import { lstatSync, readFileSync } from "node:fs";
import { CliRefusalError } from "@tela/core";
import { REMOTE_MCP_ACCESS_FILE, writeRemoteMcpAccessPolicy } from "@tela/gateway";
import { join, resolve } from "node:path";
import { parseProductConfig, readProductConfig, writeProductConfig, type ProductConfig } from "@tela/product-config";
import {
  prepareOwnedDirectory, prepareProductServiceDirectories, withPackagedTransitionOwner,
  type OwnershipManifest, type ProductPaths, type ProductPathOptions,
} from "@tela/product-lifecycle";
import { verifyInstalledPackage, type ResolvedPackagedMenuBarLaunch } from "./runtime";

export interface PackagedBootstrapOptions {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
  readonly launchSetup?: (launch: ResolvedPackagedMenuBarLaunch) => Promise<number>;
  readonly configurationInput?: string;
}

const CONFIGURATION_LIMIT = 64 * 1024;

/** UI input stays out of process arguments and is bounded before parsing or writing. */
export async function readConfigurationInput(input: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > CONFIGURATION_LIMIT) throw new Error("product configuration exceeds size limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function regularFile(path: string): string {
  const value = resolve(path);
  const stat = lstatSync(value);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("setup/configuration requires a regular file");
  return value;
}

function configurationExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Shared installed configuration boundary; callers prove the payload/transition first. */
export async function prepareProductConfiguration(input: {
  readonly config: ProductConfig;
  readonly paths: ProductPaths;
  readonly ownership: OwnershipManifest;
  readonly home?: string;
}) {
  const { config, paths, ownership } = input;
  const configPath = join(paths.configRoot, "product-v1.json");
  const existingConfig = configurationExists(configPath) ? readProductConfig(configPath) : undefined;
  const ownedConfig = await prepareOwnedDirectory({ manifestPath: paths.installManifest,
    installId: ownership.installId, productVersion: ownership.productVersion,
    resource: { kind: "directory", id: "product-config", owner: "product", path: paths.configRoot, dataClass: "config" } });
  // First configuration is not permission to publish tools. Retain an existing
  // policy (including invalid state), and preserve legacy configured installs.
  const policyPath = join(paths.configRoot, REMOTE_MCP_ACCESS_FILE);
  if (!existingConfig && !configurationExists(policyPath)) {
    if (ownedConfig.state === "external-existing") throw Error("First remote configuration requires an owned config directory");
    writeRemoteMcpAccessPolicy(policyPath, false);
  }
  // Reserve persistent/runtime directories before the first packaged service writes into them.
  // Existing unmarked directories stay external; this never adopts old user data.
  await prepareProductServiceDirectories({
    paths,
    installId: ownership.installId,
    productVersion: ownership.productVersion,
    services: ["gateway", "chat"],
    includeCache: true,
  });
  writeProductConfig(config, configPath);
  return { configured: true, exposure: config.exposure.kind };
}

/** Bootstrap uses the installed receipt and existing setup implementation, never a source checkout. */
export async function runPackagedBootstrapCommand(args: readonly string[], options: PackagedBootstrapOptions) {
  const command = args[0];
  if (command === "bootstrap-status") {
    if (args.length !== 1) throw new CliRefusalError("usage: bootstrap-status");
    const { paths, manifest } = verifyInstalledPackage(options);
    const edition = manifest.edition === "chat" ? { edition: "chat" } : {};
    const configPath = join(paths.configRoot, "product-v1.json");
    if (!configurationExists(configPath)) return { configuration: "missing", ...edition };
    const config = readProductConfig(configPath);
    return { configuration: "configured", ...edition, publicUrl: config.exposure.publicUrl, exposureKind: config.exposure.kind, localPort: config.exposure.localPort };
  }
  if (command === "configure") {
    const commandArgs = args;
    const fromStdin = commandArgs[1] === "--stdin" && (commandArgs.length === 2 || (commandArgs.length === 3 && commandArgs[2] === "--if-missing"));
    const fromFile = commandArgs.length === 3 && commandArgs[1] === "--file";
    if (!fromStdin && !fromFile) {
      throw new CliRefusalError("usage: configure --file <product-config.json> | --stdin [--if-missing]");
    }
    let text: string;
    if (fromStdin) {
      if (options.configurationInput === undefined) throw new CliRefusalError("configuration input is missing");
      text = options.configurationInput;
    } else {
      const configFile = regularFile(commandArgs[2]!);
      if (lstatSync(configFile).size > CONFIGURATION_LIMIT) throw new Error("product configuration exceeds size limit");
      text = readFileSync(configFile, "utf8");
    }
    if (Buffer.byteLength(text) > CONFIGURATION_LIMIT) throw new Error("product configuration exceeds size limit");
    const config = parseProductConfig(JSON.parse(text));
    const { paths, ownership, manifest } = verifyInstalledPackage(options);
    const chatEdition = manifest.edition === "chat";
    const configPath = join(paths.configRoot, "product-v1.json");
    return withPackagedTransitionOwner({ paths, installId: ownership.installId }, async () => {
      if (commandArgs.includes("--if-missing") && configurationExists(configPath)) throw new CliRefusalError("configuration already exists; first-use setup preserved it");
      // Re-prove the launcher after acquiring the transition owner. Do not
      // replace a configured route while a Gateway may still hold its old configuration.
      verifyInstalledPackage(options);
      if (chatEdition && configurationExists(configPath)) {
        const existing = readProductConfig(configPath);
        if (JSON.stringify(existing) !== JSON.stringify(config)) throw Error("Changing an existing Tela Chat route requires explicit route migration; settings preserved");
      }
      return prepareProductConfiguration({ config, paths, ownership,
        ...(options.pathOptions?.home ? { home: options.pathOptions.home } : {}) });
    });
  }
  throw new CliRefusalError("Work setup is not included in this package edition");
}
