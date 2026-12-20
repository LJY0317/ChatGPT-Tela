import { resolveProductPaths, type ProductPaths } from "@tela/product-lifecycle";
import {
  checkTailscaleBackendHealth,
  SystemTailscaleCommandRunner,
  tailscaleBackendDiagnosisCause,
  tailscaleDiagnosisDetail,
} from "@tela/tailscale-ingress";
import { hasEffectiveProductConfig, readEffectiveProductConfig } from "./product-config-selection";

/** Why a web provider could not reach this device's Remote connector right now,
 * or undefined when it can or when Tela does not own the public route. Only a
 * Tailscale state that positively blocks Funnel counts: an unknown state is not
 * a reason to hold back a delegation. */
export async function remoteConnectorBlocker(paths: ProductPaths = resolveProductPaths()): Promise<string | undefined> {
  if (!hasEffectiveProductConfig(paths)) return undefined;
  const config = readEffectiveProductConfig(paths);
  if (config.exposure.kind !== "tailscale-funnel") return undefined;
  const health = await checkTailscaleBackendHealth(
    new SystemTailscaleCommandRunner(config.exposure.tailscaleCli),
    AbortSignal.timeout(10_000),
  ).catch(() => undefined);
  if (!health || health.state === "ready" || health.state === "unavailable") return undefined;
  return tailscaleDiagnosisDetail(tailscaleBackendDiagnosisCause(health));
}
