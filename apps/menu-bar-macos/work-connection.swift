#if canImport(TelaLocalization)
import TelaLocalization
#endif
import Foundation

struct TelaLocalPluginStatus: Decodable {
  struct Profile: Decodable { let slot: Int; let state: String }
  let source: String
  let profiles: [Profile]
}

struct TelaLocalPluginPresentation {
  let label: String
  let guidance: String?
  let openApp: Bool
  init(state: String) {
    switch state {
    case "prepare": (label, guidance, openApp) = ("Plugin: Not prepared", nil, false)
    case "install": (label, guidance, openApp) = ("Plugin: Not installed", "Install Tela Local in ChatGPT’s Plugins Directory.", true)
    case "update": (label, guidance, openApp) = ("Plugin: Update needed", "Update Tela Local in ChatGPT’s Plugins Directory.", true)
    case "disabled": (label, guidance, openApp) = ("Plugin: Off", "Manage the plugin in ChatGPT.", true)
    case "ready": (label, guidance, openApp) = ("Plugin: Enabled", "Select Tela Local in a new local ChatGPT Desktop chat.", true)
    case "customized": (label, guidance, openApp) = ("Plugin: Custom source kept", "Manage the plugin in ChatGPT.", true)
    default: (label, guidance, openApp) = ("Plugin: Couldn't check", "Check the plugin in ChatGPT.", true)
    }
  }
}

// A running local service is independent of public Web ingress and does not
// prove that the user installed or enabled a plugin in ChatGPT Desktop.
struct TelaLocalChatPresentation {
  let serviceState: String
  var status: String {
    switch serviceState {
    case "Ready": return telaText("Running")
    case "Stopped": return telaText("Off")
    case "Unavailable": return telaText("Unavailable")
    default: return telaText("Checking…")
    }
  }
}

struct TelaStartPresentation {
  let webConfigured: Bool
  let chatReady: Bool
  let gatewayReady: Bool
  var shouldOfferStart: Bool { !chatReady || (webConfigured && !gatewayReady) }
  var title: String { webConfigured ? telaText("Start Tela") : telaText("Start Tela Chat") }
}

enum TelaRequestBudget {
  static func seconds(path: String, method: String) -> TimeInterval {
    path.hasPrefix("v1/ingress?") ? 30 : 4
  }
}

struct TelaWebConfig: Decodable, Equatable {
  struct ProfileConfig: Decodable, Equatable {
    let enabled: Bool?
    let alias: String?
  }
  struct Provider: Decodable, Equatable {
    let enabled: Bool
    let mode: String
    let concurrency: Int
    let profiles: [String: ProfileConfig]?
  }
  let approvalAutomation: String
  let enabledProviders: [String]
  let providers: [String: Provider]

  var valid: Bool {
    ["off", "full_access"].contains(approvalAutomation)
  }
  var autoApproveToolRequests: Bool { approvalAutomation == "full_access" }
  func isEnabled(_ provider: String) -> Bool { providers[provider]?.enabled == true }
  func profileConfig(_ provider: String, slot: Int) -> ProfileConfig? {
    providers[provider]?.profiles?[String(slot)]
  }
  func profileAlias(_ provider: String, slot: Int) -> String? {
    profileConfig(provider, slot: slot)?.alias
  }
  func effectiveProfileState(_ provider: String, slot: Int) -> String {
    guard isEnabled(provider) else { return "disabled_by_provider" }
    return profileConfig(provider, slot: slot)?.enabled == false ? "disabled_by_profile" : "enabled"
  }
}

struct TelaWebProfiles: Decodable, Equatable {
  struct Profile: Decodable, Equatable {
    let providerId: String
    let profileSlot: Int
    let alias: String?
    let present: Bool
    let providerEnabled: Bool
    let profileEnabled: Bool?
    let enabled: Bool
    let effectiveState: String
    let concurrency: Int
  }
  let profiles: [Profile]
}

struct TelaWebProviderPresentation: Equatable {
  let enabled: Bool?
  var statusLabel: String {
    switch enabled {
    case true: return "Connected"
    case false: return "Not connected"
    case nil: return "Status unavailable"
    }
  }
  var primaryActionTitle: String { enabled == true ? "Sign in again…" : "Connect…" }
  var canDisable: Bool { enabled == true }
}

struct TelaWebProfileRowPresentation: Equatable {
  enum ToggleAction: Equatable { case none, disable, enable }
  let providerName: String
  let slot: Int
  let alias: String?
  let present: Bool
  let providerEnabled: Bool?
  let profileEnabled: Bool?
  let effectiveState: String?
  let activityStatus: String?

  var title: String {
    let base = "\(providerName) · " + String(format: telaText("Profile %d"), slot)
    if let alias, !alias.isEmpty { return "\(base) (\(alias))" }
    return base
  }

  var stateLabel: String {
    switch effectiveState {
    case "disabled_by_provider": return "Off (provider off)"
    case "disabled_by_profile": return "Off"
    case "enabled": return present ? "Enabled" : "Not connected"
    default: return "Status unavailable"
    }
  }

  var subtitle: String {
    let stateText = telaText(stateLabel)
    if let activityStatus, !activityStatus.isEmpty, activityStatus != "Not checked" {
      return "\(stateText) · \(telaText(activityStatus))"
    }
    return stateText
  }

  var toggleAction: ToggleAction {
    if profileEnabled == false { return .enable }
    if effectiveState == "enabled" && present { return .disable }
    return .none
  }

  var toggleActionTitle: String? {
    switch toggleAction {
    case .disable: return "Turn off…"
    case .enable: return "Turn on"
    case .none: return nil
    }
  }

  var canEditAlias: Bool { present || alias != nil || profileEnabled != nil }
}

struct TelaWorkFirstPromptPresentation: Equatable {
  static let providerNames: [(id: String, name: String)] = [
    ("gemini", "Gemini"), ("ai-studio", "AI Studio"),
  ]
  static func name(of id: String) -> String { providerNames.first { $0.id == id }?.name ?? id }
  let providerId: String
  let providerName: String
  var prompt: String {
    String(format: telaText("Ask %@ to review this plan and point out anything missing."), providerName)
  }
  init?(enabledProviders: [String], preferredProvider: String? = nil) {
    let selectedId: String?
    if let preferredProvider, enabledProviders.contains(preferredProvider) {
      selectedId = preferredProvider
    } else {
      selectedId = enabledProviders.first { id in Self.providerNames.contains { $0.id == id } }
    }
    guard let selectedId,
          let match = Self.providerNames.first(where: { $0.id == selectedId }) else { return nil }
    providerId = match.id
    providerName = match.name
  }
}
