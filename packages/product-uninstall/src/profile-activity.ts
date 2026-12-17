import { observeProductActivity, productActivityPath, type ProductPaths } from "@tela/product-lifecycle";

export function profileSetupActivityBlockers(paths: ProductPaths, installId: string): readonly string[] {
  const blockers: string[] = [];
  for (let profileSlot = 1; profileSlot <= 99; profileSlot += 1) {
    const path = productActivityPath(paths.runtimeRoot, "profile-setup", String(profileSlot));
    try {
      const state = observeProductActivity({ path, installId, kind: "profile-setup", scope: String(profileSlot) });
      if (state === "active") blockers.push(`profile ${profileSlot} setup is active`);
      else if (state === "drift") blockers.push(`profile ${profileSlot} setup activity ownership is ambiguous`);
    } catch {
      blockers.push(`profile ${profileSlot} setup activity state is unreadable or unsafe`);
    }
  }
  return Object.freeze(blockers);
}
