import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type TelaServiceId = "gateway" | "chat";

export interface ProductPaths {
  readonly binaryRoot: string;
  readonly configRoot: string;
  readonly stateRoot: string;
  readonly cacheRoot: string;
  readonly logsRoot: string;
  readonly runtimeRoot: string;
  readonly installManifest: string;
  readonly macAppLibrary?: string;
  serviceState(service: TelaServiceId): string;
  serviceRuntime(service: TelaServiceId): string;
}

export interface ProductPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

function envPath(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? resolve(value) : undefined;
}

export function resolveProductPaths(options: ProductPathOptions = {}): ProductPaths {
  const identifiers = PRODUCT_IDENTIFIERS;
  const platform = options.platform ?? process.platform;
  const home = resolve(options.home ?? homedir());
  const env = options.environment ?? process.env;
  let configRoot: string;
  let binaryRoot: string;
  let stateRoot: string;
  let cacheRoot: string;
  let logsRoot: string;
  let runtimeRoot: string;

  if (platform === "darwin") {
    const support = join(home, "Library", "Application Support", identifiers.dataDirectory);
    binaryRoot = join(support, "bin");
    configRoot = join(support, "config");
    stateRoot = join(support, "state");
    runtimeRoot = join(support, "runtime");
    cacheRoot = join(home, "Library", "Caches", identifiers.dataDirectory);
    logsRoot = join(home, "Library", "Logs", identifiers.dataDirectory);
  } else if (platform === "win32") {
    const roaming = envPath(env, "APPDATA") ?? join(home, "AppData", "Roaming");
    const local = envPath(env, "LOCALAPPDATA") ?? join(home, "AppData", "Local");
    configRoot = join(roaming, identifiers.dataDirectory);
    const localRoot = join(local, identifiers.dataDirectory);
    binaryRoot = join(localRoot, "bin");
    stateRoot = join(localRoot, "state");
    runtimeRoot = join(localRoot, "runtime");
    cacheRoot = join(localRoot, "cache");
    logsRoot = join(localRoot, "logs");
  } else {
    binaryRoot = join(envPath(env, "XDG_DATA_HOME") ?? join(home, ".local", "share"), identifiers.xdgDirectory, "bin");
    configRoot = join(envPath(env, "XDG_CONFIG_HOME") ?? join(home, ".config"), identifiers.xdgDirectory);
    stateRoot = join(envPath(env, "XDG_STATE_HOME") ?? join(home, ".local", "state"), identifiers.xdgDirectory);
    cacheRoot = join(envPath(env, "XDG_CACHE_HOME") ?? join(home, ".cache"), identifiers.xdgDirectory);
    logsRoot = join(stateRoot, "logs");
    const xdgRuntime = envPath(env, "XDG_RUNTIME_DIR");
    runtimeRoot = xdgRuntime ? join(xdgRuntime, identifiers.xdgDirectory) : join(stateRoot, "runtime");
  }

  return Object.freeze({
    ...(platform === "darwin" ? { macAppLibrary: join(home, "Library") } : {}),
    binaryRoot,
    configRoot,
    stateRoot,
    cacheRoot,
    logsRoot,
    runtimeRoot,
    installManifest: join(stateRoot, "install", identifiers.ownershipManifest),
    serviceState: (service: TelaServiceId) => join(stateRoot, "services", service),
    serviceRuntime: (service: TelaServiceId) => join(runtimeRoot, "services", service),
  });
}
