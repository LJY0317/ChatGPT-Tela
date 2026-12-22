import Foundation
@main struct Probe { @MainActor static func main() {
telaReloadUILanguage(at: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
let activation = try! JSONDecoder().decode(TelaLocalPluginStatus.self, from: Data("{\"source\":\"prepared\",\"profiles\":[{\"slot\":1,\"state\":\"install\"},{\"slot\":2,\"state\":\"disabled\"}]}".utf8))
precondition(activation.profiles.count == 2)
precondition(TelaLocalPluginPresentation(state: "ready").label == "Plugin: Enabled")
precondition(TelaLocalPluginPresentation(state: "disabled").label == "Plugin: Off")
precondition(TelaLocalPluginPresentation(state: "install").openApp)
precondition(TelaLocalPluginPresentation(state: "ready").openApp)
precondition(TelaLocalPluginPresentation(state: "unknown").label != TelaLocalPluginPresentation(state: "ready").label)
precondition(TelaLocalChatPresentation(serviceState: "Ready").status == "Running")
precondition(TelaLocalChatPresentation(serviceState: "Stopped").status == "Off")
precondition(TelaLocalChatPresentation(serviceState: "Unavailable").status == "Unavailable")
let localStart = TelaStartPresentation(webConfigured: false, chatReady: true, gatewayReady: false)
precondition(!localStart.shouldOfferStart && localStart.title == "Start Tela Chat")
precondition(TelaStartPresentation(webConfigured: false, chatReady: false, gatewayReady: false).shouldOfferStart)
let webStart = TelaStartPresentation(webConfigured: true, chatReady: true, gatewayReady: false)
precondition(webStart.shouldOfferStart && webStart.title == "Start Tela")
precondition(!TelaStartPresentation(webConfigured: true, chatReady: true, gatewayReady: true).shouldOfferStart)
precondition(TelaRequestBudget.seconds(path: "v1/ingress?public=1", method: "GET") == 30)

let freshWebConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
  {"approvalAutomation":"full_access","enabledProviders":[],"providers":{"ai-studio":{"enabled":false,"mode":"playground","concurrency":2},"gemini":{"enabled":false,"mode":"task","concurrency":2}}}
  """.utf8))
precondition(freshWebConfig.valid && freshWebConfig.autoApproveToolRequests && !freshWebConfig.isEnabled("ai-studio") && !freshWebConfig.isEnabled("gemini"))
let offWebConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
  {"approvalAutomation":"off","enabledProviders":["gemini"],"providers":{"ai-studio":{"enabled":false,"mode":"playground","concurrency":2},"gemini":{"enabled":true,"mode":"task","concurrency":2}}}
  """.utf8))
precondition(offWebConfig.valid && !offWebConfig.autoApproveToolRequests && !offWebConfig.isEnabled("ai-studio") && offWebConfig.isEnabled("gemini"))
precondition(TelaWebProviderPresentation(enabled: false) == TelaWebProviderPresentation(enabled: false))
let profileWebConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
  {"approvalAutomation":"full_access","enabledProviders":["ai-studio"],"providers":{"ai-studio":{"enabled":true,"mode":"playground","concurrency":2,"profiles":{"2":{"enabled":false,"alias":"Work"}}},"gemini":{"enabled":false,"mode":"task","concurrency":2}}}
  """.utf8))
precondition(profileWebConfig.effectiveProfileState("ai-studio", slot: 1) == "enabled")
precondition(profileWebConfig.effectiveProfileState("ai-studio", slot: 2) == "disabled_by_profile")
precondition(profileWebConfig.effectiveProfileState("gemini", slot: 1) == "disabled_by_provider")
precondition(profileWebConfig.profileAlias("ai-studio", slot: 2) == "Work")
let decodedProfiles = try! JSONDecoder().decode(TelaWebProfiles.self, from: Data("""
  {"profiles":[
    {"providerId":"ai-studio","profileSlot":1,"present":true,"providerEnabled":true,"enabled":true,"effectiveState":"enabled","concurrency":2},
    {"providerId":"ai-studio","profileSlot":2,"alias":"Work","present":true,"providerEnabled":true,"profileEnabled":false,"enabled":false,"effectiveState":"disabled_by_profile","concurrency":4}
  ]}
  """.utf8))
precondition(decodedProfiles.profiles.count == 2 && decodedProfiles.profiles[1].alias == "Work")
let enabledRow = TelaWebProfileRowPresentation(
  providerName: "AI Studio", slot: 1, alias: nil, present: true, providerEnabled: true,
  profileEnabled: nil, effectiveState: "enabled", activityStatus: "In use"
)
precondition(enabledRow.title == "AI Studio · Profile 1" && enabledRow.subtitle == "Enabled · In use" && enabledRow.toggleAction == .disable && enabledRow.toggleActionTitle == "Turn off…" && enabledRow.canEditAlias)
let disabledRow = TelaWebProfileRowPresentation(
  providerName: "AI Studio", slot: 2, alias: "Work", present: true, providerEnabled: true,
  profileEnabled: false, effectiveState: "disabled_by_profile", activityStatus: nil
)
precondition(disabledRow.title == "AI Studio · Profile 2 (Work)" && disabledRow.subtitle == "Off" && disabledRow.toggleAction == .enable && disabledRow.toggleActionTitle == "Turn on" && disabledRow.canEditAlias)
let providerOffRow = TelaWebProfileRowPresentation(
  providerName: "Gemini", slot: 1, alias: nil, present: true, providerEnabled: false,
  profileEnabled: nil, effectiveState: "disabled_by_provider", activityStatus: nil
)
precondition(providerOffRow.subtitle == "Off (provider off)" && providerOffRow.toggleAction == .none && providerOffRow.canEditAlias)
precondition(TelaWebProviderPresentation(enabled: false).statusLabel == "Not connected" && TelaWebProviderPresentation(enabled: false).primaryActionTitle == "Connect…" && !TelaWebProviderPresentation(enabled: false).canDisable)
precondition(TelaWebProviderPresentation(enabled: true).statusLabel == "Connected" && TelaWebProviderPresentation(enabled: true).primaryActionTitle == "Sign in again…" && TelaWebProviderPresentation(enabled: true).canDisable)
precondition(TelaWebProviderPresentation(enabled: nil).statusLabel == "Status unavailable" && !TelaWebProviderPresentation(enabled: nil).canDisable)
precondition(TelaWorkFirstPromptPresentation(enabledProviders: []) == nil)
let firstGeminiPrompt = TelaWorkFirstPromptPresentation(enabledProviders: ["ai-studio", "gemini"], preferredProvider: "gemini")
precondition(firstGeminiPrompt?.providerId == "gemini" && firstGeminiPrompt?.providerName == "Gemini")
precondition(firstGeminiPrompt?.prompt == "Ask Gemini to review this plan and point out anything missing.")
let fallbackPrompt = TelaWorkFirstPromptPresentation(enabledProviders: ["ai-studio"], preferredProvider: "gemini")
precondition(fallbackPrompt?.providerId == "ai-studio" && fallbackPrompt?.prompt == "Ask AI Studio to review this plan and point out anything missing.")

#if !TELA_CHAT_GUI
let geminiHome = FileManager.default.temporaryDirectory.appendingPathComponent("tela-gemini-profile-" + UUID().uuidString)
defer { try? FileManager.default.removeItem(at: geminiHome) }
let geminiDirectory = geminiHome.appendingPathComponent(ProductIdentity.applicationSupportPath)
  .appendingPathComponent("gemini-profiles")
func readGeminiProfiles() -> [TelaGeminiProfile] {
  TelaGeminiProfileStore.read(homeDirectory: geminiHome, environment: [:])
}
precondition(readGeminiProfiles() == [.init(slot: 1, status: .unverified)])
precondition(!FileManager.default.fileExists(atPath: geminiHome.path))
try! FileManager.default.createDirectory(at: geminiDirectory, withIntermediateDirectories: true)
func writeGeminiRecord(_ slot: Int, _ profileId: String, login: String = "signed_in",
                       connector: String? = nil, verifiedAt: String = "2026-12-08T00:00:00Z") {
  var record: [String: Any] = ["version": 1, "slot": slot, "profileId": profileId,
    "loginStatus": login, "verifiedAt": verifiedAt]
  if let connector { record["connectorStatus"] = connector }
  try! JSONSerialization.data(withJSONObject: record).write(to: geminiDirectory.appendingPathComponent("Profile\(slot).json"))
}
writeGeminiRecord(3, "Profile3-Gemini-Tela")
precondition(readGeminiProfiles() == [.init(slot: 1, status: .unverified), .init(slot: 3, status: .verified)])
writeGeminiRecord(1, "Profile1-Gemini-Tela")
writeGeminiRecord(2, "Profile9-Gemini-Tela")
writeGeminiRecord(4, "Profile4-Gemini-Tela", connector: "unknown")
writeGeminiRecord(5, "Profile5-Gemini-Tela", login: "signed_out")
writeGeminiRecord(6, "Profile6-Gemini-Tela", verifiedAt: "")
try! Data("{".utf8).write(to: geminiDirectory.appendingPathComponent("Profile7.json"))
try! FileManager.default.createSymbolicLink(at: geminiDirectory.appendingPathComponent("Profile8.json"),
  withDestinationURL: geminiDirectory.appendingPathComponent("Profile1.json"))
writeGeminiRecord(9, "Profile9-Gemini-Tela", connector: "user_confirmed")
try! Data("temporary".utf8).write(to: geminiDirectory.appendingPathComponent("Profile9.json.tmp-42"))
try! Data("invalid slot".utf8).write(to: geminiDirectory.appendingPathComponent("Profile100.json"))
let geminiProfiles = readGeminiProfiles()
precondition(geminiProfiles.map(\.slot) == Array(1...9))
precondition(geminiProfiles.map(\.status) == [.verified, .unavailable, .verified, .unavailable,
  .unavailable, .unavailable, .unavailable, .unavailable, .verified])
precondition(geminiProfiles[0].setupArguments == ["web", "connect", "--provider", "gemini"])
precondition(geminiProfiles[2].setupArguments == ["web", "connect", "--provider", "gemini", "--slot", "3"])
let override = ["TELA_PROFILE_ROOT": "~/\(ProductIdentity.applicationSupportPath)"]
precondition(TelaGeminiProfileStore.read(homeDirectory: geminiHome, environment: override) == geminiProfiles)
print("Gemini profile record identity, saved status, slot discovery and setup arguments passed")
#endif

} }
