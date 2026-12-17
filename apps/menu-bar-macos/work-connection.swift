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
