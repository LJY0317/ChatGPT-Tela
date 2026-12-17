#if canImport(TelaLocalization)
import TelaLocalization
#endif
import Foundation
import ServiceManagement
import CoreServices

// This entry runs in the containing app, never a separate login-item bundle.
enum TelaBackgroundRegistration {
  private static func statusName(_ status: SMAppService.Status) -> String {
    switch status {
    case .enabled: return "enabled"
    case .requiresApproval: return "requiresApproval"
    case .notRegistered: return "notRegistered"
    case .notFound: return "notFound"
    @unknown default: return "unknown"
    }
  }

  private static func report(_ error: NSError, phase: String, before: String, after: String) -> Int32 {
    // No localizedDescription, bundle URL or userInfo: these can contain local paths.
    let fields: [String: Any] = ["error_domain": error.domain, "error_code": error.code,
      "phase": phase, "status_before": before, "status_after": after]
    if let data = try? JSONSerialization.data(withJSONObject: fields) {
      fputs(String(decoding: data, as: UTF8.self) + "\n", stderr)
    }
    return 1
  }

  private static func isValidRetiredAgentPlist(_ name: String) -> Bool {
    guard name.hasPrefix(ProductIdentity.macLaunchAgentPrefix), name.hasSuffix(".plist") else { return false }
    let stem = name.dropFirst(ProductIdentity.macLaunchAgentPrefix.count).dropLast(".plist".count)
    return !stem.isEmpty && stem.allSatisfy { ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "-" }
  }

  static func run(_ args: [String]) -> Int32 {
    guard args.count == 2,
          Bundle.main.bundleIdentifier == ProductIdentity.macMenuBarBundleId,
          ["status", "register", "unregister", "refresh-unregister", "unload"].contains(args[0]),
          (["chat", "gateway", "menu-bar"].map({ ProductIdentity.macLaunchAgentPrefix + $0 + ".plist" }).contains(args[1])
            || (args[0] == "unregister" && isValidRetiredAgentPlist(args[1])))
    else { return 2 }
    // Sparkle can replace the app at the same URL. Refresh its LaunchServices
    // identity before ServiceManagement resolves the bundled plist, including
    // the status preflight used before reserving new registration ownership.
    if args[0] == "register" || args[0] == "status" || args[0] == "refresh-unregister" {
      let result = LSRegisterURL(Bundle.main.bundleURL as CFURL, true)
      guard result == 0 else {
        return report(NSError(domain: NSOSStatusErrorDomain, code: Int(result)),
          phase: "launch_services", before: "unknown", after: "unknown")
      }
    }
    let service = SMAppService.agent(plistName: args[1])
    let before = service.status
    do {
      switch args[0] {
      case "register":
        // Do not override the user's disabled/approval-required state.
        if before == .notFound || before == .notRegistered {
          try service.register()
        }
      case "unload":
        if before == .requiresApproval {
          fputs("\(ProductBrand.name) background activity requires approval in System Settings; update postponed.\n", stderr)
          return 1
        }
        if before == .enabled { try service.unregister() }
      case "unregister":
        if before == .enabled || before == .requiresApproval { try service.unregister() }
      case "refresh-unregister":
        // Recovery must preserve a user's approval decision, including a race
        // between the caller's status check and this mutation.
        if before == .requiresApproval {
          print(statusName(before))
          return 0
        }
        if before == .enabled { try service.unregister() }
      default: break
      }
      let status = statusName(args[0] == "status" ? before : service.status)
      guard status != "unknown" else { return 1 }
      print(status)
      return 0
    } catch {
      return report(error as NSError, phase: "service_management",
        before: statusName(before), after: statusName(service.status))
    }
  }
}
