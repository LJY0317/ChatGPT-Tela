import { existsSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import {
  appendBugReport,
  CliRefusalError,
  createBugReport,
  listBugReports,
  normalizeUtf8Text,
  readBugReport,
  readUtf8TextFile,
  resolveBugReport,
  type BugReportEnvironment,
  type BugReportStatus,
} from "@tela/core";
import {
  packagedProductManifestPath,
  readOwnershipManifest,
  readPackagedProductManifest,
  resolveProductPaths,
  type ProductPaths,
} from "@tela/product-lifecycle";

export const BUG_USAGE = "bug <report|list|show|note|resolve>";

const BUG_HELP = `Usage:
  tela bug report --title "<one-line summary>" (--body-file <UTF-8 file> | --body "<short text>") [--ref <incident_ref>]...
  tela bug list [--status open|resolved|all] [--limit <1-200>]
  tela bug show --ref <bug_ref>
  tela bug note --ref <bug_ref> (--body-file <UTF-8 file> | --body "<short text>")
  tela bug resolve --ref <bug_ref> [--note "<text>"]

Notes:
  Reports are stored locally as private files under Tela logs (redacted best-effort, never auto-uploaded).
  Report code defects and also confusing help, errors or defaults, or anything that needed a workaround or repeated attempts.
  Use note to add what you learn later about a reported cause instead of filing it again.
  Leave out other projects' content, full prompts and secrets; keep only what reproduces the problem.
  On Windows PowerShell 5.1, prefer --body-file with a UTF-8 file to avoid pipe/quote corruption.

Examples:
  # macOS / Linux
  cat <<'EOF' > /tmp/tela-bug.md
  ## What I tried
  ## Command
  ## Expected
  ## Actual
  ## Result JSON
  ## diagnosticRef
  EOF
  tela bug report --title "web ask failed to recover turn" --body-file /tmp/tela-bug.md --ref incident_...

  # Windows PowerShell
  @'
  ## What I tried
  ## Command
  ## Expected
  ## Actual
  ## Result JSON
  ## diagnosticRef
  '@ | Set-Content -Encoding UTF8 "$env:TEMP\\tela-bug.md"
  tela bug report --title "web ask failed to recover turn" --body-file "$env:TEMP\\tela-bug.md" --ref incident_...
`;

export interface BugCommandOptions {
  readonly paths?: Pick<ProductPaths, "logsRoot" | "installManifest">;
  readonly edition?: "full" | "chat" | "source";
  readonly payloadRoot?: string;
  readonly productVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly osRelease?: string;
  readonly now?: number;
  readonly writeStdout?: (text: string) => void;
}

function resolveEnvironment(
  paths: Pick<ProductPaths, "logsRoot" | "installManifest">,
  options: BugCommandOptions,
): BugReportEnvironment {
  let productVersion = options.productVersion;
  if (!productVersion && options.payloadRoot && existsSync(packagedProductManifestPath(options.payloadRoot))) {
    try {
      productVersion = readPackagedProductManifest(options.payloadRoot).productVersion;
    } catch {
      // Fall back to ownership manifest or source default.
    }
  }
  if (!productVersion) {
    try {
      productVersion = readOwnershipManifest(paths.installManifest)?.productVersion;
    } catch {
      // Uninstalled or unreadable ownership manifest.
    }
  }
  return {
    productVersion: productVersion ?? "0.0.0-source",
    edition: options.edition ?? "source",
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    osRelease: options.osRelease ?? release(),
  };
}

function parseOptions(
  args: readonly string[],
  allowedSingle: readonly string[],
  allowedMulti: readonly string[] = [],
): { readonly single: ReadonlyMap<string, string>; readonly multi: ReadonlyMap<string, readonly string[]> } {
  const single = new Map<string, string>();
  const multi = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const isSingle = allowedSingle.includes(token);
    const isMulti = allowedMulti.includes(token);
    if (!isSingle && !isMulti) {
      throw new CliRefusalError(`unknown bug option: ${token}`);
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CliRefusalError(`${token} requires a value`);
    }
    i++;
    if (isSingle) {
      if (single.has(token)) throw new CliRefusalError(`repeated bug option: ${token}`);
      single.set(token, value);
    } else {
      const list = multi.get(token) ?? [];
      list.push(value);
      multi.set(token, list);
    }
  }
  return { single, multi };
}

function resolveReportBody(single: ReadonlyMap<string, string>, command = "report"): string {
  const hasBody = single.has("--body");
  const hasBodyFile = single.has("--body-file");
  if (hasBody && hasBodyFile) {
    throw new CliRefusalError("--body and --body-file are mutually exclusive");
  }
  if (!hasBody && !hasBodyFile) {
    throw new CliRefusalError(`bug ${command} requires --body-file <path> or --body <text>`);
  }
  if (hasBody) {
    const text = normalizeUtf8Text(single.get("--body")!);
    if (!text.trim()) throw new CliRefusalError("--body must be non-empty");
    return text;
  }
  const filePath = single.get("--body-file")!;
  const read = readUtf8TextFile(filePath);
  if (!read.ok) {
    if (read.reason === "not_regular_file") {
      throw new CliRefusalError(`--body-file must be a regular file: ${filePath}`);
    }
    if (read.reason === "empty") {
      throw new CliRefusalError("--body-file must be non-empty");
    }
    throw new CliRefusalError(`Cannot read --body-file: ${read.detail ?? filePath}`);
  }
  return read.text;
}

export async function runBugCli(args: readonly string[], options: BugCommandOptions = {}): Promise<void> {
  const write = options.writeStdout ?? (text => { process.stdout.write(text); });
  const subcommand = args[0];
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help"
    || args.includes("--help") || args.includes("-h")) {
    write(BUG_HELP);
    return;
  }

  const paths = options.paths ?? resolveProductPaths();
  const diagnosticsRoot = join(paths.logsRoot, "diagnostics");
  const rest = args.slice(1);

  if (subcommand === "report") {
    const { single, multi } = parseOptions(rest, ["--title", "--body", "--body-file"], ["--ref"]);
    const title = single.get("--title");
    if (!title) throw new CliRefusalError("bug report requires --title <one-line summary>");
    const body = resolveReportBody(single);
    const refs = multi.get("--ref");
    const result = createBugReport(diagnosticsRoot, {
      title,
      body,
      environment: resolveEnvironment(paths, options),
      ...(refs ? { refs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === "list") {
    const { single } = parseOptions(rest, ["--status", "--limit"]);
    const status = single.get("--status") as BugReportStatus | "all" | undefined;
    const limitRaw = single.get("--limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limitRaw !== undefined && (!Number.isInteger(limit) || !/^\d+$/.test(limitRaw))) {
      throw new CliRefusalError("invalid --limit: expected positive integer");
    }
    const result = listBugReports(diagnosticsRoot, {
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === "show") {
    const { single } = parseOptions(rest, ["--ref"]);
    const ref = single.get("--ref");
    if (!ref) throw new CliRefusalError("bug show requires --ref <bug_ref>");
    const result = readBugReport(diagnosticsRoot, ref);
    write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === "note") {
    const { single } = parseOptions(rest, ["--ref", "--body", "--body-file"]);
    const ref = single.get("--ref");
    if (!ref) throw new CliRefusalError("bug note requires --ref <bug_ref>");
    const result = appendBugReport(diagnosticsRoot, { ref, body: resolveReportBody(single, "note"),
      ...(options.now !== undefined ? { now: options.now } : {}) });
    write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (subcommand === "resolve") {
    const { single } = parseOptions(rest, ["--ref", "--note"]);
    const ref = single.get("--ref");
    if (!ref) throw new CliRefusalError("bug resolve requires --ref <bug_ref>");
    const note = single.get("--note");
    const result = resolveBugReport(diagnosticsRoot, {
      ref,
      ...(note !== undefined ? { note } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  throw new CliRefusalError(`usage: tela ${BUG_USAGE}`);
}
