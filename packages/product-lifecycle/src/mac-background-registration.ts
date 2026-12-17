import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { basename, dirname, join } from "node:path";
import type { ServiceRegistrationIdentity } from "./ownership";

export const MAC_PARENT_BUNDLE_ID = PRODUCT_IDENTIFIERS.macMenuBarBundleId;
export const MAC_REGISTRATION_HELPER = PRODUCT_IDENTIFIERS.macMenuBarPath;
export const MAC_LAUNCHER = PRODUCT_IDENTIFIERS.macLauncherPath;

export function macAgentPath(root: string, label: string): string {
  const prefix = PRODUCT_IDENTIFIERS.macLaunchAgentPrefix;
  if (!label.startsWith(prefix) || !/^(chat|gateway|menu-bar)$/.test(label.slice(prefix.length))) throw Error("unsupported Tela bundle agent");
  return join(root, "Contents", "Library", "LaunchAgents", label + ".plist");
}

export function macAgentRoot(identity: ServiceRegistrationIdentity, label: string, retired = false): string {
  if (identity.platform !== "darwin" || !identity.macBundleProgram || !identity.definitionPath) throw Error("not a bundled macOS agent");
  const path = identity.definitionPath;
  const root = dirname(dirname(dirname(dirname(path))));
  const prefix = PRODUCT_IDENTIFIERS.macLaunchAgentPrefix;
  const expected = retired && label.startsWith(prefix) && /^[a-z0-9-]+$/.test(label.slice(prefix.length))
    ? join(root, "Contents", "Library", "LaunchAgents", label + ".plist") : macAgentPath(root, label);
  if (!root.endsWith(".app") || expected !== path) throw Error("invalid bundled macOS agent path");
  return root;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
export function renderMacBundleAgent(label: string, program: string, args: readonly string[], menu = false): string {
  if (program !== MAC_LAUNCHER) throw Error("unsupported macOS bundle agent executable");
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0"><dict>\n'
    + '<key>Label</key><string>' + xml(label) + '</string>\n'
    + '<key>BundleProgram</key><string>' + xml(program) + '</string>\n'
    + '<key>ProgramArguments</key><array>' + [basename(program), ...args].map(arg => '<string>' + xml(arg) + '</string>').join("") + '</array>\n'
    + '<key>RunAtLoad</key>' + (menu ? '<true/>' : '<false/>') + '\n'
    + '<key>LimitLoadToSessionType</key><string>Aqua</string>\n'
    + '<key>ProcessType</key><string>' + (menu ? 'Interactive' : 'Background') + '</string>\n</dict></plist>\n';
}
