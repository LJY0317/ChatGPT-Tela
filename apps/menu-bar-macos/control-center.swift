#if canImport(TelaLocalization)
import TelaLocalization
#endif
import AppKit
import Foundation

// A status-bar utility's control surface accepts keyboard input without taking
// application activation away from the user's foreground app.
@MainActor
private final class TelaControlCenterPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

private struct ControlCenterServiceDescriptor: Decodable {
  let service: String
  let endpoint: String
  let bearerToken: String
}

private struct ControlCenterServiceStatus: Decodable {
  let service: String
  let state: String
}

struct ControlCenterIngressStatus: Decodable, Equatable {
  let publicAvailability: String?
  let contractVersion: Int
  let availability: String
  let cause: String
  let detail: String
  let exposureKind: String?
  let externalClientReachability: String?

  var warning: String? {
    guard availability == "unavailable", cause != "remote-mcp-tools-paused" else { return nil }
    switch cause {
    case "tailscale-stopped", "tailscale-backend-unreachable", "tailscale-offline":
      return "Connect Tailscale to restore the external connector."
    case "tailscale-needs-login":
      return "Sign in to Tailscale to restore the external connector."
    default:
      return detail
    }
  }
}

// A single on-demand snapshot of the independent Web broker, not a login check.
private struct TelaWebCapacity: Decodable {
  let profiles: [Profile]
  struct Profile: Decodable {
    let providerId: String
    let profileSlot: Int
    let active: Int?
    let brokerState: String
    let inspectActive: Bool?
    let cleanupActive: Bool?

    var status: String {
      if brokerState == "unavailable" || active == nil { return "Status unavailable" }
      if inspectActive == true || cleanupActive == true || (active ?? 0) > 0 { return "In use" }
      return "No active delegation"
    }
  }
}

private struct TelaChatFolderStatus: Decodable { let roots: [String]; let applied: Bool }

private enum TelaLocalMcpPermission: String, CaseIterable, Sendable {
  case full, files, readOnly = "read-only"

  var title: String {
    switch self {
    case .full: return "Full"
    case .files: return "Files"
    case .readOnly: return "Read-only"
    }
  }

  var detail: String {
    switch self {
    case .full: return "Read, edit, and run commands."
    case .files: return "Read and edit files; no commands."
    case .readOnly: return "Read only; no edits or commands."
    }
  }

  private var permissionArguments: [String] { self == .full ? [] : ["--permission", rawValue] }
  var configArguments: [String] { ["local-mcp", "config"] + permissionArguments }

  // The installed launcher generates the registration. Accept only the selected
  // mode; an older or malformed response must not silently widen permissions.
  func copiedConfiguration(_ result: (Int32, Data)) -> String? {
    guard result.0 == 0, let object = try? JSONSerialization.jsonObject(with: result.1) as? [String: Any],
          let servers = object["mcpServers"] as? [String: Any],
          let server = servers["tela-local"] as? [String: Any],
          let command = server["command"] as? String, command.hasPrefix("/"),
          let args = server["args"] as? [String], args == ["local-mcp"] + permissionArguments,
          let sanitized = try? JSONSerialization.data(withJSONObject: ["mcpServers": ["tela-local": ["command": command, "args": args]]], options: [.prettyPrinted, .sortedKeys]) else { return nil }
    return String(data: sanitized, encoding: .utf8)
  }
}

private struct TelaDiagnosticCaptureStatus: Decodable {
  let enabled: Bool
  let mode: String
  let minutesRemaining: Int?
}

private struct TelaBootstrapStatus: Decodable {
  let configuration: String
  let publicUrl: String?
  let edition: String?
  let localPort: Int?
  let exposureKind: String?
}

// A single presentation decision from the installed launcher's observed contract.
// A saved OFF preference is not proof that the public listener has closed.
private struct TelaRemoteAccessSnapshot: Decodable {
  let contractVersion: Int
  let authentication: String
  let configurationState: String
  let policy: String
  let endpointConfigured: Bool
  let desiredAdmission: String
  let observedAdmission: String
  let applied: Bool
  let transportState: String
  let routeState: String

  var valid: Bool {
    contractVersion == 1 && ["none", "oauth", "unconfigured", "unknown"].contains(authentication)
      && ["configured", "unconfigured", "invalid"].contains(configurationState)
      && ["legacy-enabled", "enabled", "disabled", "invalid"].contains(policy)
      && ["allowed", "blocked"].contains(desiredAdmission)
      && ["allowed", "blocked", "unknown"].contains(observedAdmission)
      && ["unconfigured", "not-listening", "starting", "listening", "draining", "closing", "start-failed", "cleanup-failed", "unknown"].contains(transportState)
      && ["unconfigured", "unknown", "present", "external", "absent", "preserved"].contains(routeState)
  }

  var verifiedOff: Bool {
    configurationState != "invalid" && policy != "invalid" && applied && desiredAdmission == "blocked" && observedAdmission == "blocked"
      && transportState == "not-listening" && ["absent", "external", "preserved"].contains(routeState)
  }
  var transitional: Bool {
    ["starting", "draining", "closing"].contains(transportState)
  }
  var stateLabel: String {
    if configurationState == "invalid" || policy == "invalid" { return "Remote settings need repair" }
    if desiredAdmission == "blocked" {
      if ["draining", "closing"].contains(transportState) { return "Turning off…" }
      if verifiedOff { return "Off" }
      if !endpointConfigured && configurationState == "unconfigured" && transportState == "unconfigured" && observedAdmission != "allowed" { return "Not configured" }
      if !endpointConfigured && configurationState == "unconfigured" && observedAdmission != "allowed" { return "Not configured · closure unverified" }
      return "Off not confirmed"
    }
    if transportState == "starting" { return "Turning on…" }
    if transportState == "start-failed" { return "Could not turn on" }
    if applied && observedAdmission == "allowed" && transportState == "listening" {
      if authentication == "none" { return "Open without sign-in" }
      if authentication == "oauth" { return "Sign-in required" }
    }
    return "Remote status unverified"
  }
  var verifiedOpen: Bool { ["Open without sign-in", "Sign-in required"].contains(stateLabel) }
  var canEnable: Bool {
    valid && endpointConfigured && configurationState == "configured" && ["none", "oauth"].contains(authentication) && policy != "invalid"
      && (verifiedOff || (desiredAdmission == "allowed" && transportState == "start-failed"))
  }
  var canDisable: Bool {
    valid && !verifiedOff && !transitional && (endpointConfigured || configurationState == "invalid" || observedAdmission == "allowed")
  }
  var retainedRoute: Bool { verifiedOff && ["external", "preserved"].contains(routeState) }
}

private struct TelaLocalDoctor: Decodable {
  let contractVersion: Int
  let installation: String
  let edition: String
  let service: String
  let folders: String
  let folderPolicy: String
  let catalog: String
  let hostConnection: String
  let next: String
  var message: String {
    guard contractVersion == 1 else { return "Connection status unavailable" }
    if installation != "verified" { return "Check Tela's installation." }
    if service != "ready" { return "Check the Chat service." }
    if folders == "none" { return "Choose a folder to use in ChatGPT." }
    if folders == "invalid" { return "Folder settings unavailable. Try refreshing." }
    if folderPolicy == "pending" { return "Folder access changed" }
    if folderPolicy != "matched" || catalog != "available" { return "Connection status unavailable" }
    return "Local service verified. App connection not tested."
  }
}


private enum ControlCenterPage: String, CaseIterable {
  case home = "Home"
  case remote = "Remote access"
  case work = "Work"
  case settings = "Settings"

  var symbol: String {
    switch self {
    case .home: return "house"
    case .remote: return "globe"
    case .work: return "terminal"
    case .settings: return "gearshape"
    }
  }
}

// Tela-owned visual choices, independent of the ChatGPT app's implementation.
// Prefer native typography; keep intentional geometry and palette in one place.
private enum TelaStyle {
  static let bodySize = NSFont.systemFontSize
  static let captionSize = NSFont.smallSystemFontSize
  static let titleFont = NSFont.systemFont(ofSize: 21, weight: .semibold)
  static let actionFont = NSFont.systemFont(ofSize: 12, weight: .regular)
  static let cardRadius: CGFloat = 10
  static let controlRadius: CGFloat = 7
  static let borderWidth: CGFloat = 0.5
  static let pageInset: CGFloat = 36
  static let pageVerticalInset: CGFloat = 38
  static let cardInset: CGFloat = 18
  static let cardVerticalInset: CGFloat = 16
  static let contentMaxWidth: CGFloat = 640
}

private enum TelaAppearance {
  enum Surface {
    case page, sidebar, cardBorder, selection, button, pressedButton, buttonBorder
    var shades: (light: CGFloat, dark: CGFloat) {
      switch self {
      case .page: return (1, 0.08)
      case .sidebar: return (0.975, 0.11)
      case .cardBorder: return (0.91, 0.22)
      case .selection: return (0.925, 0.19)
      case .button: return (1, 0.11)
      case .pressedButton: return (0.95, 0.19)
      case .buttonBorder: return (0.90, 0.25)
      }
    }
  }

  static func color(_ surface: Surface, in appearance: NSAppearance) -> NSColor {
    let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    let shades = surface.shades
    return NSColor(calibratedWhite: isDark ? shades.dark : shades.light, alpha: 1)
  }
}

private final class TelaBackgroundView: NSView {
  var isSidebar = false
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() {
    layer?.backgroundColor = TelaAppearance.color(isSidebar ? .sidebar : .page, in: effectiveAppearance).cgColor
  }
}

private final class TelaCardView: NSView {
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() {
    layer?.backgroundColor = TelaAppearance.color(.page, in: effectiveAppearance).cgColor
    layer?.borderColor = TelaAppearance.color(.cardBorder, in: effectiveAppearance).cgColor
    layer?.borderWidth = TelaStyle.borderWidth
    layer?.cornerRadius = TelaStyle.cardRadius
  }
}

private final class TelaNavigationButton: NSButton {
  var selected = false { didSet { needsDisplay = true } }
  override func draw(_ dirtyRect: NSRect) {
    if selected || isHighlighted {
      TelaAppearance.color(.selection, in: effectiveAppearance).setFill()
      NSBezierPath(roundedRect: bounds, xRadius: TelaStyle.controlRadius, yRadius: TelaStyle.controlRadius).fill()
    }
    super.draw(dirtyRect)
  }
}

private final class TelaActionButton: NSButton {
  override func draw(_ dirtyRect: NSRect) {
    let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: TelaStyle.borderWidth, dy: TelaStyle.borderWidth), xRadius: TelaStyle.controlRadius, yRadius: TelaStyle.controlRadius)
    TelaAppearance.color(isHighlighted ? .pressedButton : .button, in: effectiveAppearance).setFill()
    shape.fill()
    TelaAppearance.color(.buttonBorder, in: effectiveAppearance).setStroke()
    shape.lineWidth = TelaStyle.borderWidth
    shape.stroke()
    super.draw(dirtyRect)
  }
}

private final class FlippedDocumentView: NSView {
  override var isFlipped: Bool { true }
}

@MainActor
final class TelaControlCenterController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
  var onPreferencesChanged: (() -> Void)?
  var onConnectionProgressChanged: ((String?) -> Void)?
  var connectionOperationInProgress: Bool { operationInProgress }
  private let fileManager = FileManager.default
  private let home: URL
  init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
    home = homeDirectory
    super.init()
  }
  private var window: NSWindow?
  private var detailStack: NSStackView?
  private var detailScroll: NSScrollView?
  private var navigationButtons: [ControlCenterPage: NSButton] = [:]
  private weak var sidebarFooter: NSTextField?
  private var selectedPage: ControlCenterPage = .home
  private var serviceStates: [String: String] = [:]
  private weak var updatesSection: NSView?
  var updater: (any TelaUpdateController)?
  private var ingressStatus: ControlCenterIngressStatus?
  private var webCapacity: TelaWebCapacity?
  private var webConfig: TelaWebConfig?
  private var webProfiles: TelaWebProfiles?
  private var changingWebConfig = false
  private var webProfileMessage: String?
  private var showWorkAdvanced = false
  private var lastConnectedProvider: String?
  private var workExampleCopiedMessage: String?
  private var refreshingPage: ControlCenterPage?
  private var refreshing: Bool { refreshingPage != nil }
  private var refreshPageReadsSkipped = false
  private var refreshWaiters: [CheckedContinuation<Bool, Never>] = []
  private var changingServices = false
  private var serviceAction: String?
  private var bootstrapState = "checking"
  private var bootstrapEdition: String? = ProductIdentity.readEnv(ProductIdentity.productEditionEnv)
  private var remoteSnapshot: TelaRemoteAccessSnapshot?
  private var remoteChanging = false
  private var remoteRevision = 0
  private var remoteActionMessage: String?
  private var localCommandBusy = false
  private var localDoctorMessage: String?
  private var localMcpPermission: TelaLocalMcpPermission = .full
  var webSetupConfigured: Bool { bootstrapState == "configured" && !chatOnlyEdition }
  private var connectorURL: String?
  private var connectorLocalPort: Int?
  private var connectorExposureKind: String?
  private var savingConfiguration = false
  private var settingUp = false
  private var setupMessage: String?
#if !TELA_CHAT_GUI
  private(set) var geminiProfiles = [TelaGeminiProfile(slot: 1, status: .unchecked)]
  private var geminiSetups = Set<Int>()
  private var geminiSetupMessages: [Int: String] = [:]
#endif
  private var preparingLocalPlugin = false
  private var localPluginMessage: String?
  private var localPluginStatus: TelaLocalPluginStatus?
  private var endpointField: NSTextField?
  private var portField: NSTextField?
  private var compositionRenderPending = false
  private var exposurePicker: NSPopUpButton?
  private var exposureConsent: NSButton?
  private var endpointDraft = ""
  private var portDraft = "18743"
  private var exposureDraft = "existing-https"
  private var consentDraft = false
  private var diagnosticCaptureStatus: TelaDiagnosticCaptureStatus?
  private var diagnosticCaptureMessage = ""
  private var changingDiagnosticCapture = false
  private var chatFolders: [String] = []
  private var chatFoldersAvailable = false
  private var chatFoldersApplied = false
  private var chatFolderMessage = ""
  private var changingChatFolders = false
  private var launchingMaintenance = false
  private var operationInProgress: Bool { remoteChanging || localCommandBusy || changingDiagnosticCapture || changingServices || changingChatFolders || savingConfiguration || settingUp || preparingLocalPlugin || launchingMaintenance || changingWebConfig }
  private var preferenceError = false
  private var languageMessage: String?

  private var supportRoot: URL {
    home.appendingPathComponent(ProductIdentity.applicationSupportPath, isDirectory: true)
  }
  private var runtimeServicesRoot: URL {
    supportRoot.appendingPathComponent("runtime/services", isDirectory: true)
  }
  private var preferencesURL: URL {
    supportRoot.appendingPathComponent("config/preferences-v1.json", isDirectory: false)
  }

  func show() {
    updater?.refreshRecoveryState()
    if window == nil { buildWindow() }
    guard let window else { return }
    // Explicit Open Tela is a reveal action. An inactive utility must order the
    // panel above other apps once, without taking activation or changing its level.
    window.makeKeyAndOrderFront(nil)
    window.orderFrontRegardless()
    onWindowStateChanged?("window_shown")
    Task { await refreshCurrentPage() }
  }

  var onWindowStateChanged: ((String) -> Void)?
  var windowStateEvidence: [String: Bool] {
    ["visible": window?.isVisible == true, "key": window?.isKeyWindow == true,
      "main": window?.isMainWindow == true, "onscreen": window?.occlusionState.contains(.visible) == true]
  }
  func windowDidBecomeKey(_ notification: Notification) {
    onWindowStateChanged?("window_key")
    if selectedPage == .settings || selectedPage == .remote || bootstrapState == "missing" { Task { await refreshCurrentPage() } }
  }
  func windowDidResignKey(_ notification: Notification) { onWindowStateChanged?("window_not_key") }
  func windowDidChangeOcclusionState(_ notification: Notification) {
    onWindowStateChanged?("window_visibility_changed")
  }

  func showFirstUseIfNeeded() async {
    await loadBootstrapStatus()
    if bootstrapState == "missing" && !chatOnlyEdition { show() }
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    // The control center is a view over the background product. Closing it must not stop Tela.
    sender.orderOut(nil)
    return false
  }

  private func buildWindow() {
    let window = TelaControlCenterPanel(
      contentRect: NSRect(x: 0, y: 0, width: 900, height: 620),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    window.title = chatOnlyEdition ? ProductBrand.chat : ProductBrand.name
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.minSize = NSSize(width: 760, height: 520)
    window.backgroundColor = .windowBackgroundColor
    window.isReleasedWhenClosed = false
    window.isFloatingPanel = false
    window.level = .normal
    window.hidesOnDeactivate = false
    window.delegate = self
    window.center()

    let split = NSSplitViewController()
    let sidebar = NSViewController()
    sidebar.view = makeSidebar()
    let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebar)
    sidebarItem.minimumThickness = 190
    sidebarItem.maximumThickness = 210
    sidebarItem.canCollapse = false
    split.addSplitViewItem(sidebarItem)

    let detail = NSViewController()
    detail.view = makeDetailView()
    split.addSplitViewItem(NSSplitViewItem(viewController: detail))
    window.contentViewController = split
    self.window = window
    renderCurrentPage()
  }

  private func makeSidebar() -> NSView {
    let container = TelaBackgroundView()
    container.isSidebar = true
    container.wantsLayer = true
    let stack = NSStackView()
    stack.distribution = .fill
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
      stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
      stack.topAnchor.constraint(equalTo: container.topAnchor, constant: 22),
    ])
    let heading = label(chatOnlyEdition ? ProductBrand.chat : ProductBrand.name)
    heading.font = .systemFont(ofSize: 14, weight: .medium)
    stack.addArrangedSubview(heading)
    stack.setCustomSpacing(20, after: heading)
    for page in ControlCenterPage.allCases where page != .work || !chatOnlyEdition {
      let button = TelaNavigationButton(title: telaText(page.rawValue), target: self, action: #selector(selectPage(_:)))
      button.setButtonType(.momentaryChange)
      button.isBordered = false
      button.alignment = .left
      button.title = "  " + telaText(page.rawValue)
      button.font = .systemFont(ofSize: TelaStyle.bodySize, weight: .regular)
      button.image = NSImage(systemSymbolName: page.symbol, accessibilityDescription: nil)?
        .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: TelaStyle.bodySize, weight: .regular))
      button.imagePosition = .imageLeading
      button.imageScaling = .scaleProportionallyDown
      button.wantsLayer = true
      button.layer?.cornerRadius = TelaStyle.controlRadius
      button.setAccessibilityLabel(telaText(page.rawValue))
      button.identifier = NSUserInterfaceItemIdentifier(page.rawValue)
      button.keyEquivalent = page == .settings ? "," : String(ControlCenterPage.allCases.firstIndex(of: page)! + 1)
      button.keyEquivalentModifierMask = .command
      stack.addArrangedSubview(button)
      button.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
      button.heightAnchor.constraint(equalToConstant: 34).isActive = true
      navigationButtons[page] = button
    }
    updateNavigation()
    let footer = label(telaText("Tela runs in the background."), style: .caption1)
    sidebarFooter = footer
    footer.textColor = .secondaryLabelColor
    footer.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(footer)
    NSLayoutConstraint.activate([
      footer.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
      footer.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
      footer.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -22),
    ])
    return container
  }

  private func updateNavigation() {
    for (page, button) in navigationButtons {
      let selected = page == selectedPage
      button.state = .off
      (button as? TelaNavigationButton)?.selected = selected
      button.contentTintColor = .labelColor
      button.title = "  " + telaText(page.rawValue)
      button.setAccessibilityLabel(telaText(page.rawValue))
      button.setAccessibilityValue(selected ? telaText("Selected") : "")
    }
  }

  private func refreshLanguagePresentation() {
    updateNavigation()
    sidebarFooter?.stringValue = telaText("Tela runs in the background.")
    renderCurrentPage()
  }

  @objc private func changeUILanguage(_ sender: NSPopUpButton) {
    guard let raw = sender.selectedItem?.representedObject as? String,
          let selection = TelaUILanguage(rawValue: raw) else { return }
    do {
      try telaSetUILanguage(selection, at: preferencesURL)
      languageMessage = nil
      preferenceError = false
      refreshLanguagePresentation()
      onPreferencesChanged?()
    } catch {
      languageMessage = "Couldn't save the language setting."
      sender.selectItem(at: TelaUILanguage.allCases.firstIndex(of: telaUILanguage()) ?? 0)
      renderCurrentPage()
    }
  }

  private func makeDetailView() -> NSView {
    let scroll = NSScrollView()
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    scroll.drawsBackground = true
    scroll.backgroundColor = .textBackgroundColor
    let document = FlippedDocumentView()
    document.translatesAutoresizingMaskIntoConstraints = false
    let stack = NSStackView()
    stack.distribution = .fill
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    document.addSubview(stack)
    scroll.documentView = document
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: document.centerXAnchor),
      stack.leadingAnchor.constraint(greaterThanOrEqualTo: document.leadingAnchor, constant: TelaStyle.pageInset),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: document.trailingAnchor, constant: -TelaStyle.pageInset),
      stack.widthAnchor.constraint(lessThanOrEqualToConstant: TelaStyle.contentMaxWidth),
      stack.topAnchor.constraint(equalTo: document.topAnchor, constant: TelaStyle.pageVerticalInset),
      document.bottomAnchor.constraint(equalTo: stack.bottomAnchor, constant: TelaStyle.pageVerticalInset),
      document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
    ])
    let contentWidth = stack.widthAnchor.constraint(equalTo: document.widthAnchor, constant: -2 * TelaStyle.pageInset)
    contentWidth.priority = .defaultHigh
    contentWidth.isActive = true
    detailStack = stack
    detailScroll = scroll
    return scroll
  }

  private func label(_ text: String, style: NSFont.TextStyle = .body) -> NSTextField {
    let field = NSTextField(wrappingLabelWithString: telaText(text))
    field.font = .systemFont(ofSize: style == .caption1 ? TelaStyle.captionSize : TelaStyle.bodySize)
    field.maximumNumberOfLines = 0
    return field
  }

  private func sectionTitle(_ title: String) -> NSTextField {
    let field = label(title)
    field.font = TelaStyle.titleFont
    return field
  }

  private func secondary(_ text: String) -> NSTextField {
    let field = label(text)
    field.textColor = .secondaryLabelColor
    return field
  }

  private func clearDetail() {
    guard let stack = detailStack else { return }
    for view in stack.arrangedSubviews { stack.removeArrangedSubview(view); view.removeFromSuperview() }
  }

  private func append(_ view: NSView, to stack: NSStackView) {
    stack.addArrangedSubview(view)
    view.translatesAutoresizingMaskIntoConstraints = false
    view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
  }

  private func card(_ title: String? = nil) -> NSStackView {
    let container = TelaCardView()
    container.wantsLayer = true
    let content = NSStackView()
    content.distribution = .fill
    content.orientation = .vertical
    content.alignment = .leading
    content.spacing = 14
    content.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(content)
    NSLayoutConstraint.activate([
      content.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: TelaStyle.cardInset),
      content.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -TelaStyle.cardInset),
      content.topAnchor.constraint(equalTo: container.topAnchor, constant: TelaStyle.cardVerticalInset),
      content.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -TelaStyle.cardVerticalInset),
    ])
    if let detailStack {
      if let title {
        let heading = label(title)
        heading.font = .systemFont(ofSize: TelaStyle.bodySize, weight: .medium)
        append(heading, to: detailStack)
        detailStack.setCustomSpacing(10, after: heading)
      }
      append(container, to: detailStack)
      detailStack.setCustomSpacing(24, after: container)
    }
    return content
  }

  private func actionButton(_ title: String, action: Selector) -> NSButton {
    let button = TelaActionButton(title: telaText(title), target: self, action: action)
    button.setButtonType(.momentaryPushIn)
    button.isBordered = false
    button.wantsLayer = true
    button.font = TelaStyle.actionFont
    button.contentTintColor = .labelColor
    button.translatesAutoresizingMaskIntoConstraints = false
    button.heightAnchor.constraint(equalToConstant: 28).isActive = true
    let width = (button.title as NSString).size(withAttributes: [.font: button.font!]).width + 24
    button.widthAnchor.constraint(greaterThanOrEqualToConstant: ceil(width)).isActive = true
    return button
  }

  private func row(_ title: String, subtitle: String? = nil, control: NSView, in stack: NSStackView, emphasized: Bool = false) {
    let row = NSView()
    let text = NSStackView()
    text.distribution = .fill
    text.orientation = .vertical
    text.alignment = .leading
    text.spacing = 4
    let name = label(title)
    name.font = .systemFont(ofSize: TelaStyle.bodySize, weight: emphasized ? .semibold : .regular)
    append(name, to: text)
    if let subtitle { append(secondary(subtitle), to: text) }
    text.translatesAutoresizingMaskIntoConstraints = false
    control.translatesAutoresizingMaskIntoConstraints = false
    row.addSubview(text)
    row.addSubview(control)
    control.setContentHuggingPriority(.required, for: .horizontal)
    control.setContentCompressionResistancePriority(.required, for: .horizontal)
    append(row, to: stack)
    // Text receives exactly the space left by the trailing control. Its wrapping measurement
    // must never compete with a spacer for width during asynchronous status refresh.
    NSLayoutConstraint.activate([
      text.leadingAnchor.constraint(equalTo: row.leadingAnchor),
      text.trailingAnchor.constraint(equalTo: control.leadingAnchor, constant: -TelaStyle.cardInset),
      control.trailingAnchor.constraint(equalTo: row.trailingAnchor),
      text.centerYAnchor.constraint(equalTo: row.centerYAnchor),
      control.centerYAnchor.constraint(equalTo: row.centerYAnchor),
      row.heightAnchor.constraint(greaterThanOrEqualTo: text.heightAnchor),
      row.heightAnchor.constraint(greaterThanOrEqualTo: control.heightAnchor),
    ])
    let height = row.heightAnchor.constraint(equalTo: text.heightAnchor)
    height.priority = .defaultLow
    height.isActive = true
  }

  private func divider(in stack: NSStackView) {
    let line = NSBox()
    line.boxType = .separator
    append(line, to: stack)
  }

  private func addStatus(_ title: String, value: String, subtitle: String? = nil, to stack: NSStackView) {
    let state = label("● " + telaText(value))
    state.font = .systemFont(ofSize: TelaStyle.captionSize, weight: .medium)
    state.textColor = value == "Needs attention" || value == "Unavailable" ? .systemOrange : .secondaryLabelColor
    row(title, subtitle: subtitle, control: state, in: stack)
  }

  // Native list sections follow the design's hairlines and platform typography.
  // Existing complex Work session views retain their proven layouts.
  private func listSection(_ title: String) -> NSStackView {
    let content = NSStackView()
    content.orientation = .vertical
    content.alignment = .leading
    content.distribution = .fill
    content.spacing = 10
    if let stack = detailStack {
      let heading = label(title)
      heading.font = .systemFont(ofSize: TelaStyle.bodySize, weight: .semibold)
      append(heading, to: stack)
      stack.setCustomSpacing(8, after: heading)
      append(content, to: stack)
      stack.setCustomSpacing(18, after: content)
      divider(in: content)
    }
    return content
  }

  private func planned(_ title: String, subtitle: String? = nil, in stack: NSStackView) {
    let tag = secondary("Planned")
    tag.font = .systemFont(ofSize: TelaStyle.captionSize)
    row(title, subtitle: subtitle, control: tag, in: stack)
    divider(in: stack)
  }

  var chatOnlyEdition: Bool {
#if TELA_CHAT_GUI
    return true
#else
    return bootstrapEdition == "chat"
#endif
  }
#if !TELA_CHAT_GUI
  func refreshGeminiProfiles() {
    guard !chatOnlyEdition else { return }
    geminiProfiles = TelaGeminiProfileStore.read(homeDirectory: home)
  }

  func geminiProfileSummary(_ profile: TelaGeminiProfile) -> String {
    if geminiSetups.contains(profile.slot) { return telaText("Gemini setup in progress…") }
    return geminiSetupMessages[profile.slot].map { profile.summary + "\n" + telaText($0) } ?? profile.summary
  }

  func canSetUpGeminiProfile(_ slot: Int) -> Bool {
    !chatOnlyEdition && installedServiceControlsAvailable() && !geminiSetups.contains(slot)
  }

  func setUpGeminiProfile(slot: Int) {
    guard canSetUpGeminiProfile(slot),
          let profile = geminiProfiles.first(where: { $0.slot == slot }),
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    geminiSetups.insert(slot)
    geminiSetupMessages.removeValue(forKey: slot)
    if selectedPage == .home { renderCurrentPage() }
    let arguments = profile.setupArguments
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: arguments) }.value
      geminiSetups.remove(slot)
      refreshGeminiProfiles()
      if result.0 != 0 {
        geminiSetupMessages[slot] = "Gemini setup wasn’t completed."
      } else if geminiProfiles.first(where: { $0.slot == slot })?.status != .verified {
        geminiSetupMessages[slot] = "Gemini setup status could not be confirmed."
      }
      if selectedPage == .home { renderCurrentPage() }
    }
  }

#endif
  private var remoteStateLabel: String {
    if remoteChanging && remoteSnapshot == nil { return "Checking status…" }
    return remoteSnapshot?.stateLabel ?? "Remote status unverified"
  }

  private func addReachSummary() {
    guard let stack = detailStack else { return }
    let reach = listSection("Connection")
    let local = availability(for: "chat")
    let nodes = NSStackView()
    nodes.orientation = .horizontal
    nodes.alignment = .centerY
    nodes.distribution = .fill
    nodes.spacing = 6
    var reachNodes: [NSStackView] = []
    for (symbol, title, status) in [("app", "Local apps", "App connection not tested"),
                                    ("laptopcomputer", "This Mac", local),
                                    ("globe", "Other devices", remoteStateLabel)] {
      if !reachNodes.isEmpty {
        let arrow = NSImageView()
        arrow.image = NSImage(systemSymbolName: reachNodes.count == 1 ? "arrow.right" : "arrow.left", accessibilityDescription: nil)
        arrow.contentTintColor = .secondaryLabelColor
        arrow.widthAnchor.constraint(equalToConstant: 18).isActive = true
        nodes.addArrangedSubview(arrow)
      }
      let node = NSStackView()
      node.orientation = .vertical
      node.alignment = .centerX
      node.spacing = 4
      let image = NSImageView()
      image.image = NSImage(systemSymbolName: symbol, accessibilityDescription: telaText(title))
      image.contentTintColor = .secondaryLabelColor
      image.widthAnchor.constraint(equalToConstant: 24).isActive = true
      image.heightAnchor.constraint(equalToConstant: 24).isActive = true
      node.addArrangedSubview(image)
      node.addArrangedSubview(label(title))
      let state = secondary(status)
      state.alignment = .center
      node.addArrangedSubview(state)
      nodes.addArrangedSubview(node)
      if let first = reachNodes.first { node.widthAnchor.constraint(equalTo: first.widthAnchor).isActive = true }
      reachNodes.append(node)
    }
    append(nodes, to: reach)
    divider(in: reach)
    let open = actionButton("Remote access", action: #selector(openRemotePage))
    row("Other devices", control: open, in: reach)
    stack.setCustomSpacing(18, after: reach)
  }

  private func addFolderList() {
    let folders = listSection("Local folders")
    if !chatFoldersAvailable { append(secondary("Folder settings unavailable. Try refreshing."), to: folders) }
    else if chatFolders.isEmpty { append(secondary("No folders added."), to: folders) }
    for (index, path) in chatFolders.enumerated() {
      let remove = actionButton("Remove access…", action: #selector(removeChatFolder(_:)))
      remove.tag = index
      remove.isEnabled = !operationInProgress
      row(URL(fileURLWithPath: path).lastPathComponent, subtitle: path, control: remove, in: folders)
      divider(in: folders)
    }
    let choose = actionButton("Choose folder…", action: #selector(chooseChatFolder))
    choose.isEnabled = chatFoldersAvailable && !operationInProgress
    row("Approve local folders", control: choose, in: folders)
    if chatFoldersAvailable && !chatFoldersApplied && serviceStates["chat"] == "Ready" {
      let apply = actionButton("Apply Chat settings…", action: #selector(applyChatFolders))
      apply.isEnabled = !operationInProgress
      row("Folder access changed", control: apply, in: folders)
    }
    if !chatFolderMessage.isEmpty { append(secondary(chatFolderMessage), to: folders) }
    append(secondary("Approved folders allow reading and editing. Shell commands use OS user permissions."), to: folders)
    planned("Read-only folder access", in: folders)
  }

  private func addOtherLocalApps() {
    let apps = listSection("Local apps")
    addLocalMcpPermissionPicker(in: apps)
    divider(in: apps)
    for title in ["Claude", "Gemini CLI", "Other MCP clients"] {
      let copy = actionButton("Copy MCP configuration", action: #selector(copyLocalConfiguration))
      copy.isEnabled = installedServiceControlsAvailable() && !operationInProgress
      row(title, subtitle: "Local stdio · app connection not tested", control: copy, in: apps)
      divider(in: apps)
    }
    let diagnostics = actionButton("Check connection", action: #selector(checkLocalConnection))
    diagnostics.isEnabled = installedServiceControlsAvailable() && !operationInProgress
    row("Connection check", subtitle: localDoctorMessage, control: diagnostics, in: apps)
  }

  private func addLocalMcpPermissionPicker(in section: NSStackView) {
    let picker = NSPopUpButton()
    for mode in TelaLocalMcpPermission.allCases {
      picker.addItem(withTitle: telaText(mode.title))
      picker.lastItem?.representedObject = mode.rawValue
    }
    picker.selectItem(at: TelaLocalMcpPermission.allCases.firstIndex(of: localMcpPermission) ?? 0)
    picker.target = self
    picker.action = #selector(changeLocalMcpPermission(_:))
    picker.setAccessibilityLabel(telaText("Permissions for copied config"))
    picker.isEnabled = installedServiceControlsAvailable() && !operationInProgress
    row("Permissions for copied config", subtitle: localMcpPermission.detail, control: picker, in: section)
  }

  @objc private func changeLocalMcpPermission(_ sender: NSPopUpButton) {
    guard !operationInProgress, let raw = sender.selectedItem?.representedObject as? String,
          let mode = TelaLocalMcpPermission(rawValue: raw), mode != localMcpPermission else { return }
    localMcpPermission = mode
    localDoctorMessage = nil
    renderCurrentPage()
  }

  @objc private func copyLocalConfiguration() {
    guard !operationInProgress, let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let mode = localMcpPermission
    localCommandBusy = true
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runChatFolderCommand(launcher, mode.configArguments) }.value
      localCommandBusy = false
      if let text = mode.copiedConfiguration(result) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        localDoctorMessage = "Local MCP configuration copied."
      } else { localDoctorMessage = "Local MCP configuration unavailable." }
      renderCurrentPage()
    }
  }

  @objc private func checkLocalConnection() {
    guard !operationInProgress, let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    localCommandBusy = true
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runChatFolderCommand(launcher, ["local-mcp", "doctor"]) }.value
      localCommandBusy = false
      localDoctorMessage = result.0 == 0
        ? (try? JSONDecoder().decode(TelaLocalDoctor.self, from: result.1))?.message ?? "Connection status unavailable"
        : "Connection status unavailable"
      renderCurrentPage()
    }
  }

  @objc private func openRemotePage() {
    selectedPage = .remote
    updateNavigation()
    renderCurrentPage()
    detailScroll?.contentView.scroll(to: .zero)
    Task { await refreshCurrentPage() }
  }

  private func renderRemotePage() {
    guard let stack = detailStack else { return }
    pageHeader(remoteStateLabel)
    let status = listSection("Remote access")
    if let snapshot = remoteSnapshot, snapshot.valid {
      if snapshot.verifiedOpen || (snapshot.verifiedOff && snapshot.canEnable) {
        let toggle = NSSwitch()
        toggle.state = snapshot.verifiedOpen ? .on : .off
        toggle.target = self
        toggle.action = #selector(toggleRemoteAccess(_:))
        toggle.isEnabled = !operationInProgress && !refreshing
        toggle.setAccessibilityLabel(telaText("Allow remote requests"))
        row("Allow remote requests", subtitle: snapshot.stateLabel, control: toggle, in: status)
      } else {
        addStatus("Allow remote requests", value: snapshot.stateLabel, to: status)
        if snapshot.canEnable {
          let retry = actionButton("Try turning on again…", action: #selector(enableRemoteAccess))
          retry.isEnabled = !operationInProgress && !refreshing
          status.addArrangedSubview(retry)
        }
        if snapshot.canDisable {
          let disable = actionButton(snapshot.desiredAdmission == "blocked" ? "Retry turning off…" : "Turn off…", action: #selector(disableRemoteAccess))
          disable.isEnabled = !operationInProgress && !refreshing
          status.addArrangedSubview(disable)
        }
      }
      divider(in: status)
      addStatus("New requests", value: snapshot.observedAdmission == "allowed" ? "Allowed" : snapshot.observedAdmission == "blocked" ? "Blocked" : "Unverified", to: status)
      divider(in: status)
      let transportLabels = ["unconfigured": "Not configured", "not-listening": "Closed", "starting": "Turning on…",
        "listening": "Listening", "draining": "Finishing accepted work", "closing": "Closing…", "start-failed": "Could not turn on",
        "cleanup-failed": "Off not confirmed", "unknown": "Unverified"]
      addStatus("Tela connection", value: transportLabels[snapshot.transportState] ?? "Unverified", to: status)
      divider(in: status)
      let routeLabels = ["unconfigured": "Not configured", "present": "Present", "external": "External route kept",
        "absent": "Removed", "preserved": "Route preserved", "unknown": "Unverified"]
      let route = routeLabels[snapshot.routeState] ?? "Unverified"
      if connectorURL != nil { row("Route", subtitle: route, control: actionButton("Copy connection address", action: #selector(copyConnectionAddress)), in: status) }
      else { addStatus("Route", value: route, to: status) }
      if snapshot.retainedRoute { append(secondary("Tela's listener is closed. An external or unproven route remains."), to: status) }
      if snapshot.authentication == "none" && snapshot.endpointConfigured {
        append(secondary("This preview has no authentication. Anyone with the address can use its tools. For development only."), to: status)
      }
      if snapshot.endpointConfigured && !chatOnlyEdition {
        append(secondary("Work uses this connection for tool requests. Turning it off can affect running Work."), to: status)
      }
    } else {
      append(secondary("Remote status unverified"), to: status)
      status.addArrangedSubview(actionButton("Refresh status", action: #selector(refreshPage)))
    }
    if bootstrapState == "configured", let snapshot = remoteSnapshot, snapshot.valid,
       snapshot.desiredAdmission == "blocked", !snapshot.transitional {
      if serviceStates["gateway"] == "Stopped" {
        let start = actionButton("Start Gateway", action: #selector(startRemoteGateway))
        start.isEnabled = !operationInProgress && !refreshing
        row("Gateway", subtitle: "Start Gateway, then check remote access.", control: start, in: status)
      } else if serviceStates["gateway"] == "Ready" && snapshot.transportState == "unconfigured" && !snapshot.applied {
        let restart = actionButton("Apply remote settings…", action: #selector(restartRemoteGateway))
        restart.isEnabled = !operationInProgress && !refreshing
        row("Gateway", subtitle: "Start Gateway, then check remote access.", control: restart, in: status)
      }
    }
    if let remoteActionMessage { append(secondary(remoteActionMessage), to: status) }
    if bootstrapState == "missing" {
      addRemoteConfigurationForm(to: listSection("Connection settings"))
    } else if bootstrapState == "configured" {
      let connection = listSection("Connection settings")
      if let address = connectorURL {
        let text = secondary(address); text.isSelectable = true
        append(text, to: connection)
      }
      if let port = connectorLocalPort { addStatus("Local port", value: String(port), to: connection) }
      if let kind = connectorExposureKind {
        addStatus("Connection type", value: kind == "tailscale-funnel" ? "Tailscale Funnel" : "Existing HTTPS route", to: connection)
      }
      planned("Edit configured route and port", in: connection)
      row("Remote ChatGPT plugins", control: actionButton("Manage…", action: #selector(openChatGPTPlugins)), in: connection)
      if let setupMessage { append(secondary(setupMessage), to: connection) }
    }
    let access = listSection("Access control")
    planned("Standard sign-in", in: access)
    planned("Read, edit and command permissions", in: access)
    planned("Signed-in devices", subtitle: "Device-level authorization is not implemented.", in: access)
    stack.addArrangedSubview(actionButton("Refresh status", action: #selector(refreshPage)))
  }

  private func loadRemoteStatus() async {
    guard !remoteChanging,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let revision = remoteRevision
    let result = await Task.detached { Self.runChatFolderCommand(launcher, ["remote-mcp", "status"]) }.value
    guard revision == remoteRevision, !remoteChanging else { return }
    remoteSnapshot = Self.decodeRemoteStatus(result)
  }

  private nonisolated static func decodeRemoteStatus(_ result: (Int32, Data)) -> TelaRemoteAccessSnapshot? {
    guard result.0 == 0, let snapshot = try? JSONDecoder().decode(TelaRemoteAccessSnapshot.self, from: result.1),
          snapshot.valid else { return nil }
    return snapshot
  }

  @objc private func toggleRemoteAccess(_ sender: NSSwitch) {
    let enable = sender.state == .on
    sender.state = remoteSnapshot?.verifiedOpen == true ? .on : .off
    changeRemoteAccess(enable: enable)
  }
  @objc private func enableRemoteAccess() { changeRemoteAccess(enable: true) }
  @objc private func disableRemoteAccess() { changeRemoteAccess(enable: false) }

  private func changeRemoteAccess(enable: Bool) {
    guard !operationInProgress, !refreshing, let snapshot = remoteSnapshot,
          enable ? snapshot.canEnable : snapshot.canDisable,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let alert = NSAlert()
    alert.alertStyle = .warning
    let unauthenticated = snapshot.authentication == "none"
    alert.messageText = telaText(enable ? (unauthenticated ? "Turn on unauthenticated remote access?" : "Turn on remote access?") : "Turn off remote access?")
    alert.informativeText = telaText(enable
      ? (unauthenticated ? "Anyone with the address can use Tela's tools. This is a development connection, not a secure sign-in." : "Only clients approved with the owner password can use remote tools.")
      : chatOnlyEdition ? "New requests will be blocked. Accepted calls can finish before Tela closes its listener and removes only its owned route. Local Chat stays available."
      : "New requests will be blocked. Accepted calls can finish before Tela closes its listener and removes only its owned route. Work uses this route too. Local Chat stays available.")
    alert.addButton(withTitle: telaText(enable ? "Turn on" : "Turn off"))
    alert.addButton(withTitle: telaText("Cancel"))
    if enable && unauthenticated {
      let acknowledge = NSButton(checkboxWithTitle: telaText("I understand there is no authentication."), target: nil, action: nil)
      alert.accessoryView = acknowledge
      guard alert.runModal() == .alertFirstButtonReturn, acknowledge.state == .on else { return }
    } else {
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    guard !operationInProgress, !refreshing, let current = remoteSnapshot,
          enable ? current.canEnable : current.canDisable else { return }
    remoteChanging = true
    remoteRevision += 1
    remoteSnapshot = nil // no fabricated transition or stale success while the command runs
    remoteActionMessage = enable ? "Requesting remote access…" : "Requesting remote shutdown…"
    renderCurrentPage()
    Task {
      let args = enable ? (unauthenticated ? ["remote-mcp", "enable", "--allow-unauthenticated-development"] : ["remote-mcp", "enable"]) : ["remote-mcp", "disable"]
      let result = await Task.detached { Self.runChatFolderCommand(launcher, args) }.value
      remoteSnapshot = Self.decodeRemoteStatus(result)
      remoteActionMessage = result.0 == 0 && remoteSnapshot != nil ? nil : "Remote change not confirmed. Refresh status."
      renderCurrentPage()
      // Only observe a transition caused by this explicit action, within a bounded
      // visible-page window. No resubmission or background connectivity probe.
      for _ in 0..<8 {
        guard remoteSnapshot?.transitional == true, selectedPage == .remote, window?.isVisible == true else { break }
        try? await Task.sleep(nanoseconds: 750_000_000)
        let next = await Task.detached { Self.runChatFolderCommand(launcher, ["remote-mcp", "status"]) }.value
        remoteSnapshot = Self.decodeRemoteStatus(next)
        renderCurrentPage()
      }
      remoteChanging = false
      if remoteSnapshot == nil { remoteActionMessage = "Remote change not confirmed. Refresh status." }
      renderCurrentPage()
      onPreferencesChanged?()
    }
  }

  @objc private func startRemoteGateway() { changeRemoteGateway(restart: false) }
  @objc private func restartRemoteGateway() { changeRemoteGateway(restart: true) }

  private func changeRemoteGateway(restart: Bool) {
    guard !operationInProgress, !refreshing, bootstrapState == "configured",
          let snapshot = remoteSnapshot, snapshot.desiredAdmission == "blocked", !snapshot.transitional,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv),
          restart ? serviceStates["gateway"] == "Ready" && snapshot.transportState == "unconfigured" && !snapshot.applied
                  : serviceStates["gateway"] == "Stopped" else { return }
    if restart {
      let alert = NSAlert()
      alert.messageText = telaText("Apply remote settings?")
      alert.informativeText = telaText("Restart only Gateway to load the saved connection settings. Check remote status afterward.")
      alert.addButton(withTitle: telaText("Apply"))
      alert.addButton(withTitle: telaText("Cancel"))
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    remoteChanging = true
    remoteRevision += 1
    remoteSnapshot = nil
    remoteActionMessage = "Checking status…"
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runChatFolderCommand(launcher, ["services", restart ? "restart" : "start", "gateway"]) }.value
      remoteChanging = false
      remoteActionMessage = result.0 == 0 ? nil : "Remote change not confirmed. Refresh status."
      await refreshCurrentPage()
      onPreferencesChanged?()
    }
  }

  private func pageHeader(_ subtitle: String, title: String? = nil) {
    guard let stack = detailStack else { return }
    let header = NSStackView()
    header.distribution = .fill
    header.orientation = .vertical
    header.alignment = .leading
    header.spacing = 6
    append(sectionTitle(title ?? selectedPage.rawValue), to: header)
    if let activity = activityMessage {
      let progress = NSProgressIndicator()
      progress.style = .spinning
      progress.controlSize = .small
      progress.isIndeterminate = true
      progress.setAccessibilityLabel(activity)
      let line = NSStackView(views: [progress, secondary(activity)])
      line.orientation = .horizontal
      line.spacing = 8
      append(line, to: header)
      progress.startAnimation(nil)
    }
    if !subtitle.isEmpty { append(secondary(subtitle), to: header) }
    append(header, to: stack)
    stack.setCustomSpacing(22, after: header)
  }

  private var activityMessage: String? {
    if remoteChanging { return remoteActionMessage ?? "Checking status…" }
    if localCommandBusy { return "Checking status…" }
    if changingServices { return serviceAction }
    if savingConfiguration { return "Saving settings…" }
    if settingUp { return "Web profile window open…" }
    if changingChatFolders { return "Updating folder access…" }
    if launchingMaintenance { return "Opening maintenance…" }
    if refreshing { return "Checking status…" }
    return nil
  }

  private func addTelaControl() {
    guard installedServiceControlsAvailable() else { return }
    let ready = webSetupConfigured
      ? ["gateway", "chat"].allSatisfy { serviceStates[$0] == "Ready" }
      : serviceStates["chat"] == "Ready"
    guard !ready || changingServices else { return }
    let connection = card(ProductBrand.name)
    if changingServices {
      append(secondary(serviceAction ?? "Updating…"), to: connection)
    } else if serviceStates.isEmpty {
      append(secondary("Checking…"), to: connection)
    } else {
      let stopped = serviceStates.values.allSatisfy { $0 == "Stopped" }
      let start = actionButton(webSetupConfigured ? "Start Tela" : "Start Tela Chat",
        action: webSetupConfigured ? #selector(startServices) : #selector(startLocalChat))
      start.isEnabled = !operationInProgress && !refreshing
      row(stopped ? "Off" : "Needs attention", control: start, in: connection)
    }
  }

  private func availability(for service: String) -> String {
    if serviceStates[service] == nil { return "Checking…" }
    if service == "chat" { return TelaLocalChatPresentation(serviceState: serviceStates["chat"]!).status }
    return serviceStates[service] == "Ready" ? "Available" : "Needs attention"
  }

  private func renderCurrentPage() {
    guard let stack = detailStack else { return }
    onConnectionProgressChanged?(activityMessage.map(telaText))
    // Preserve field editing across the synchronous rebuild.
    let editor = window?.firstResponder as? NSTextView
    let editingEndpoint = editor != nil && endpointField?.currentEditor() === editor
    let editingPort = editor != nil && portField?.currentEditor() === editor
    // Rebuilding a live field editor ends its input method's marked text.
    // Keep the view attached while reads continue updating the controller state.
    if (selectedPage == .work || selectedPage == .remote) && (editingEndpoint || editingPort) && editor?.hasMarkedText() == true {
      compositionRenderPending = true
      return
    }
    compositionRenderPending = false
    let selection = editor?.selectedRange()
    defer {
      if let window, let field = editingEndpoint ? endpointField : editingPort ? portField : nil,
         window.makeFirstResponder(field), let selection,
         let replacement = field.currentEditor() as? NSTextView {
        replacement.setSelectedRange(selection)
      }
    }
    // Read live field-editor contents before removing the controls.
    if let field = endpointField { endpointDraft = editingEndpoint ? editor!.string : field.stringValue }
    if let field = portField { portDraft = editingPort ? editor!.string : field.stringValue }
    if let picker = exposurePicker { exposureDraft = picker.selectedItem?.representedObject as? String ?? exposureDraft }
    if let consent = exposureConsent { consentDraft = consent.state == .on }
    endpointField = nil; portField = nil; exposurePicker = nil; exposureConsent = nil
    clearDetail()
    // Chat-only installs have no independent Web controls.
    if selectedPage == .work && chatOnlyEdition {
      pageHeader("Work is not included in this installation.")
      return
    }
    switch selectedPage {
    case .home:
      pageHeader(availability(for: "chat"))
      addReachSummary()
      if installedServiceControlsAvailable() {
        addFolderList()
        addLocalChatPluginSetup()
        addOtherLocalApps()
      }
      let connections = card()
      if !installedServiceControlsAvailable() {
        addStatus("Chat · This Mac", value: availability(for: "chat"),
                  subtitle: "Local tools for ChatGPT.", to: connections)
        divider(in: connections)
      }
      if chatOnlyEdition {
        addStatus("Delegate to another AI", value: "Not included", to: connections)
      } else {
        row("Delegate to another AI", subtitle: "AI connections",
          control: actionButton("Open Work", action: #selector(openWork)), in: connections)
      }
      if bootstrapState == "configured", let warning = ingressStatus?.warning {
        divider(in: connections)
        addStatus("External ChatGPT connector", value: "Unavailable", subtitle: warning, to: connections)
      }
      stack.addArrangedSubview(actionButton("Refresh status", action: #selector(refreshPage)))
    case .remote:
      renderRemotePage()
    case .work:
      pageHeader("Sign in to an AI account to start delegating chat.", title: "Delegate to another AI")
      addTelaControl()
      if let webProfileMessage { append(secondary(webProfileMessage), to: stack) }
      let connections = listSection("AI connections")
      for (provider, name) in TelaWorkFirstPromptPresentation.providerNames {
        let presentation = TelaWebProviderPresentation(enabled: webConfig?.isEnabled(provider))
        let actions = NSStackView()
        actions.orientation = .horizontal
        actions.spacing = 8
        let connectButton = actionButton(presentation.primaryActionTitle, action: #selector(openLoginSetup(_:)))
        connectButton.tag = 1
        connectButton.identifier = NSUserInterfaceItemIdentifier(provider)
        connectButton.isEnabled = installedServiceControlsAvailable() && !operationInProgress
        actions.addArrangedSubview(connectButton)
        if presentation.enabled == false, webProfiles?.profiles.contains(where: { $0.providerId == provider && $0.present }) == true {
          let enableButton = actionButton("Turn on", action: #selector(enableWebProvider(_:)))
          enableButton.identifier = NSUserInterfaceItemIdentifier(provider)
          enableButton.isEnabled = installedServiceControlsAvailable() && !operationInProgress
          actions.addArrangedSubview(enableButton)
        }
        if presentation.canDisable {
          let disableButton = actionButton("Turn off…", action: #selector(disableWebProvider(_:)))
          disableButton.identifier = NSUserInterfaceItemIdentifier(provider)
          disableButton.isEnabled = installedServiceControlsAvailable() && !operationInProgress
          actions.addArrangedSubview(disableButton)
        }
        row(name, subtitle: presentation.statusLabel, control: actions, in: connections)
      }
      if let firstPrompt = TelaWorkFirstPromptPresentation(
        enabledProviders: webConfig?.enabledProviders ?? [],
        preferredProvider: lastConnectedProvider
      ) {
        let starter = listSection("Try your first request")
        append(secondary("Paste this in your chat or coding app to test delegation:"), to: starter)
        let copyButton = actionButton("Copy example", action: #selector(copyWorkFirstPrompt))
        row(firstPrompt.providerName, control: copyButton, in: starter)
        let sample = label(firstPrompt.prompt)
        sample.isSelectable = true
        append(sample, to: starter)
        if let workExampleCopiedMessage { append(secondary(workExampleCopiedMessage), to: starter) }
      }
      let tools = listSection("File and command tools")
      append(secondary("Optional: sign-in alone works for chat. Connect Tela Remote MCP in Gemini web only if you also want file or command tools (Tela Local MCP is only for local apps, not Gemini web)."), to: tools)
      if remoteSnapshot?.desiredAdmission == "blocked" {
        append(secondary("Remote access is off; file and command tools are currently unavailable."), to: tools)
      }
      let approvalToggle = NSSwitch()
      approvalToggle.state = webConfig?.autoApproveToolRequests == true ? .on : .off
      approvalToggle.target = self
      approvalToggle.action = #selector(toggleWebApprovalAutomation(_:))
      approvalToggle.isEnabled = installedServiceControlsAvailable() && !operationInProgress && webConfig != nil
      row("Auto-approve tool requests",
          subtitle: "Automatically approves recognized tool requests in Gemini Web.",
          control: approvalToggle, in: tools)
      stack.addArrangedSubview(actionButton(showWorkAdvanced ? "Hide advanced options" : "Show advanced options",
                                            action: #selector(toggleWorkAdvanced)))
      if showWorkAdvanced {
        let concurrency = listSection("Tasks at the same time")
        for (provider, name) in TelaWorkFirstPromptPresentation.providerNames {
          let limit = webConfig?.providers[provider]?.concurrency ?? 2
          let observed = webCapacity?.profiles.filter { $0.providerId == provider } ?? []
          let activeSummary = observed.isEmpty
            ? telaText("Not checked")
            : observed.map { String(format: telaText("Profile %d: %@"), $0.profileSlot, telaText($0.status)) }.joined(separator: " · ")
          addStatus(name, value: String(format: telaText("Up to %d"), limit), subtitle: activeSummary, to: concurrency)
        }
        let profilesSection = listSection("Profiles and inspection")
        append(secondary("Manage individual profiles, labels, and inspection when no delegation is active."), to: profilesSection)
        for (provider, name) in TelaWorkFirstPromptPresentation.providerNames {
          let presentation = TelaWebProviderPresentation(enabled: webConfig?.isEnabled(provider))
          let listed = webProfiles?.profiles.filter { $0.providerId == provider } ?? []
          let observed = webCapacity?.profiles.filter { $0.providerId == provider } ?? []
          let configuredSlots = webConfig?.providers[provider]?.profiles?.keys.compactMap(Int.init) ?? []
          let slots = Set(observed.map(\.profileSlot)).union(listed.map(\.profileSlot)).union(configuredSlots).union([1]).sorted()
          for slot in slots {
            let listedRow = listed.first(where: { $0.profileSlot == slot })
            let observedRow = observed.first(where: { $0.profileSlot == slot })
            let configEntry = webConfig?.profileConfig(provider, slot: slot)
            let rowPresentation = TelaWebProfileRowPresentation(
              providerName: name,
              slot: slot,
              alias: listedRow?.alias ?? configEntry?.alias,
              present: listedRow?.present ?? (observedRow != nil),
              providerEnabled: listedRow?.providerEnabled ?? webConfig?.isEnabled(provider),
              profileEnabled: listedRow?.profileEnabled ?? configEntry?.enabled,
              effectiveState: listedRow?.effectiveState ?? webConfig?.effectiveProfileState(provider, slot: slot),
              activityStatus: observedRow?.status
            )
            let actions = NSStackView()
            actions.orientation = .horizontal
            actions.spacing = 8
            var rowActions: [(String, Selector)] = [
              (presentation.primaryActionTitle, #selector(openLoginSetup(_:))),
            ]
            if let toggleTitle = rowPresentation.toggleActionTitle {
              rowActions.append((toggleTitle, #selector(toggleWebProfileEnabled(_:))))
            }
            if rowPresentation.canEditAlias {
              rowActions.append(("Label…", #selector(editWebProfileAlias(_:))))
            }
            rowActions.append(("Inspect…", #selector(openWebInspection(_:))))
            for (title, action) in rowActions {
              let button = actionButton(title, action: action)
              button.tag = slot
              button.identifier = NSUserInterfaceItemIdentifier(provider)
              button.isEnabled = installedServiceControlsAvailable() && !operationInProgress
              actions.addArrangedSubview(button)
            }
            row(rowPresentation.title, subtitle: rowPresentation.subtitle, control: actions, in: profilesSection)
          }
        }
        if installedServiceControlsAvailable() && bootstrapState != "configured" {
          renderFirstUse()
        }
        stack.addArrangedSubview(actionButton("Refresh status", action: #selector(refreshPage)))
      }
    case .settings:
      pageHeader("")
      let language = listSection("Appearance")
      let languagePicker = NSPopUpButton()
      for (value, title) in [(TelaUILanguage.english, "English"),
                             (.korean, "한국어"), (.system, "Follow system language")] {
        languagePicker.addItem(withTitle: telaText(title))
        languagePicker.lastItem?.representedObject = value.rawValue
      }
      let selectedLanguage = telaUILanguage()
      languagePicker.selectItem(at: TelaUILanguage.allCases.firstIndex(of: selectedLanguage) ?? 0)
      languagePicker.target = self
      languagePicker.action = #selector(changeUILanguage(_:))
      languagePicker.isEnabled = !preferenceError
      row("Language", subtitle: "Changes only the Tela app interface.", control: languagePicker, in: language)
      if let languageMessage { append(secondary(languageMessage), to: language) }
      if chatOnlyEdition { addStatus("Open at login", value: "Off", to: language) }
      else { planned("Open at login", in: language) }
      planned("Menu bar preferences", in: language)
      planned("Notifications", in: language)
      let diagnostics = listSection("Detailed diagnostics")
      append(secondary("Includes conversation text, file paths, and screenshots. Stored on this Mac for up to 7 days / 64 MB."), to: diagnostics)
      let capturePicker = NSPopUpButton()
      for (value, title) in [("off", "Off"), ("15", "15 minutes"), ("until-disabled", "Until turned off")] {
        capturePicker.addItem(withTitle: telaText(title))
        capturePicker.lastItem?.representedObject = value
      }
      capturePicker.selectItem(at: diagnosticCaptureStatus?.mode == "until-disabled" ? 2 : diagnosticCaptureStatus?.enabled == true ? 1 : 0)
      capturePicker.target = self
      capturePicker.action = #selector(changeDiagnosticCapture(_:))
      capturePicker.isEnabled = !operationInProgress && installedServiceControlsAvailable() && diagnosticCaptureStatus != nil
      row("Capture", subtitle: diagnosticCaptureStatus == nil ? "Status unavailable" :
          diagnosticCaptureStatus?.mode == "timed"
            ? String(format: telaText("Expires in about %d min"), diagnosticCaptureStatus?.minutesRemaining ?? 0) : nil,
          control: capturePicker, in: diagnostics)
      if !diagnosticCaptureMessage.isEmpty { append(secondary(diagnosticCaptureMessage), to: diagnostics) }
      planned("Delete diagnostic records", in: diagnostics)
      if installedServiceControlsAvailable() {
        let background = listSection("Background services")
        let chatReady = serviceStates["chat"] == "Ready"
        let chatButton = actionButton(chatReady ? "Stop Tela Chat…" : "Start Tela Chat", action: chatReady ? #selector(stopLocalChat) : #selector(startLocalChat))
        chatButton.isEnabled = !operationInProgress && serviceStates["chat"] != nil
        row("Chat", subtitle: serviceStates["chat"] ?? "Checking…", control: chatButton, in: background)
        addStatus("Gateway", value: serviceStates["gateway"] ?? "Checking…", to: background)
        if bootstrapState == "configured" {
          let running = serviceStates.values.contains("Ready")
          let button = actionButton(running ? "Stop Tela…" : "Start Tela", action: running ? #selector(stopServices) : #selector(startServices))
          button.isEnabled = !operationInProgress
          row("Background activity", subtitle: changingServices ? "Updating…" : nil, control: button, in: background)
        }
      }
      let edition = listSection("Installation components")
      addStatus("Edition", value: chatOnlyEdition ? ProductBrand.chat : bootstrapState == "configured" || bootstrapState == "missing" ? ProductBrand.name : "Unverified", to: edition)
      planned("Add or remove components", in: edition)
      let updates = listSection("Updates")
      updatesSection = updates
      if chatOnlyEdition {
        append(secondary("Use a separately extracted Tela Chat package to upgrade."), to: updates)
      } else {
      let recovery = updater?.needsUpdateRecovery == true
      let check = actionButton(recovery ? "Resume Recovery" : updater?.recoveredPendingUpdate == true ? "Review Update…" : "Check for Updates…",
        action: recovery ? #selector(resumeUpdateRecovery) : #selector(checkForUpdates))
      check.isEnabled = (recovery ? updater?.canResumeRecovery == true : updater?.canCheck == true) && !operationInProgress
      let installed = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
      row(updater?.preparationStatus ?? updater?.availableVersion.map { String(format: telaText("Version %@ available"), $0) } ?? ProductBrand.name,
          subtitle: updater?.problem ?? String(format: telaText("Installed: %@"), installed), control: check, in: updates)
      let automatic = NSButton(checkboxWithTitle: telaText("Automatically check for updates"), target: self, action: #selector(setAutomaticUpdateChecks(_:)))
      automatic.state = updater?.automaticallyChecksForUpdates == true ? .on : .off
      updates.addArrangedSubview(automatic)
      let install = NSButton(checkboxWithTitle: telaText("Install updates automatically when no work is running"), target: self, action: #selector(setAutomaticUpdateInstalls(_:)))
      install.state = updater?.automaticallyInstallsUpdates == true ? .on : .off
      install.isEnabled = updater?.automaticallyChecksForUpdates == true
      updates.addArrangedSubview(install)
      planned("Update channel", in: updates)
      }
      let maintain = actionButton("Manage…", action: #selector(openMaintenance))
      maintain.isEnabled = !operationInProgress && installedServiceControlsAvailable()
      let advanced = listSection("Advanced")
      addLocalMcpPermissionPicker(in: advanced)
      let config = actionButton("Copy MCP configuration", action: #selector(copyLocalConfiguration))
      config.isEnabled = installedServiceControlsAvailable() && !operationInProgress
      row("Local MCP", subtitle: localDoctorMessage, control: config, in: advanced)
      if let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) {
        let path = secondary(launcher); path.isSelectable = true; append(path, to: advanced)
      }
      row("Development remote connection", control: actionButton("Remote access", action: #selector(openRemotePage)), in: advanced)
      row("Diagnostic logs", control: actionButton("Open logs", action: #selector(openDiagnosticLogs)), in: advanced)
      if !chatOnlyEdition { row("Repair or remove Tela", control: maintain, in: advanced) }
      stack.addArrangedSubview(actionButton("Refresh details", action: #selector(refreshPage)))
    }
  }

  private func loadDiagnosticCaptureStatus() async {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else {
      diagnosticCaptureStatus = nil
      return
    }
    let result = await Task.detached {
      Self.runChatFolderCommand(launcher, ["diagnostics", "capture-status"])
    }.value
    diagnosticCaptureStatus = result.0 == 0
      ? try? JSONDecoder().decode(TelaDiagnosticCaptureStatus.self, from: result.1) : nil
  }

  @objc private func changeDiagnosticCapture(_ sender: NSPopUpButton) {
    guard !operationInProgress,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv),
          let value = sender.selectedItem?.representedObject as? String else { return }
    if value != "off" {
      let alert = NSAlert()
      alert.messageText = telaText("Enable detailed diagnostics?")
      alert.informativeText = telaText("Save conversation text, file paths, and screenshots on this Mac for up to 7 days / 64 MB.")
      alert.addButton(withTitle: telaText("Enable"))
      alert.addButton(withTitle: telaText("Cancel"))
      if alert.runModal() != .alertFirstButtonReturn { renderCurrentPage(); return }
    }
    let args = value == "until-disabled" ? ["diagnostics", "capture", "--mode", "until-disabled"]
      : ["diagnostics", "capture", "--minutes", value == "off" ? "0" : "15"]
    changingDiagnosticCapture = true
    diagnosticCaptureMessage = "Saving capture setting…"
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runChatFolderCommand(launcher, args) }.value
      await loadDiagnosticCaptureStatus()
      changingDiagnosticCapture = false
      diagnosticCaptureMessage = result.0 == 0 ? "Capture setting saved." : "Couldn't change capture; check diagnostic settings."
      renderCurrentPage()
    }
  }

  @objc private func openChatGPTPlugins() {
    NSWorkspace.shared.open(URL(string: "https://chatgpt.com/plugins")!)
  }

  private func installedServiceControlsAvailable() -> Bool {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return false }
    return fileManager.isExecutableFile(atPath: launcher)
  }

  private func addLocalChatPluginSetup(showFolderShortcut: Bool = false) {
    guard installedServiceControlsAvailable() else { return }
    let local = listSection("Chat on This Mac")
    let chatReady = serviceStates["chat"] == "Ready"
    if showFolderShortcut {
      let needsFolder = chatFoldersAvailable && chatFolders.isEmpty
      let folders = actionButton(needsFolder ? "Choose folder…" : "Manage Folders…",
        action: needsFolder ? #selector(chooseChatFolder) : #selector(openLocalFolderSettings))
      folders.isEnabled = !operationInProgress
      row("Local folders", subtitle: needsFolder ? "Choose a folder to use in ChatGPT." : nil, control: folders, in: local)
      if chatFoldersAvailable && !chatFoldersApplied && chatReady {
        let apply = actionButton("Apply Chat settings…", action: #selector(applyChatFolders))
        apply.isEnabled = !operationInProgress
        row("Folder access changed", control: apply, in: local)
      }
      if !chatFolderMessage.isEmpty { append(secondary(chatFolderMessage), to: local) }
      divider(in: local)
    }
    append(secondary(String(format: telaText("Tela Chat: %@"),
      telaText(TelaLocalChatPresentation(serviceState: serviceStates["chat"] ?? "Checking…").status))), to: local)
    if chatReady {
      let stop = actionButton("Stop Tela Chat…", action: #selector(stopLocalChat))
      stop.isEnabled = !operationInProgress
      local.addArrangedSubview(stop)
    } else if serviceStates["chat"] != nil {
      let start = actionButton("Start Tela Chat", action: #selector(startLocalChat))
      start.isEnabled = !operationInProgress
      local.addArrangedSubview(start)
    }
    divider(in: local)
    if chatOnlyEdition { return }
    if localPluginStatus?.source == "prepare" {
      let prepare = actionButton("Prepare Plugin", action: #selector(prepareLocalChatPlugin))
      prepare.isEnabled = !operationInProgress
      local.addArrangedSubview(prepare)
    }
    if preparingLocalPlugin { append(secondary("Preparing plugin…"), to: local) }
    if let localPluginMessage { append(secondary(localPluginMessage), to: local) }
    if let status = localPluginStatus {
      let rows = status.source == "prepared" ? status.profiles
        : [TelaLocalPluginStatus.Profile(slot: 1, state: status.source)]
      for profile in rows {
        let presentation = TelaLocalPluginPresentation(state: profile.state)
        let title = profile.slot == 1 ? "ChatGPT" : "ChatGPT Profile \(profile.slot)"
        append(secondary(status.source == "prepared" ? title + " · " + telaText(presentation.label) : telaText(presentation.label)), to: local)
        if let guidance = presentation.guidance { append(secondary(guidance), to: local) }
        if presentation.openApp && profile.slot == 1 {
          let open = actionButton("Open app", action: #selector(openOfficialDesktop))
          open.isEnabled = !operationInProgress
          local.addArrangedSubview(open)
        }
      }
    } else { append(secondary("Checking plugin…"), to: local) }
  }

  @objc private func openLocalFolderSettings() {
    selectedPage = .home
    updateNavigation()
    renderCurrentPage()
    Task { await refreshCurrentPage() }
  }

  @objc private func prepareLocalChatPlugin() {
    guard !operationInProgress, installedServiceControlsAvailable(),
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    preparingLocalPlugin = true
    localPluginMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["local-mcp", "register"], capture: true) }.value
      preparingLocalPlugin = false
      localPluginMessage = result.0 == 0 ? nil : "Couldn't prepare the plugin. Check Tela's installation."
      await loadLocalPluginStatus()
      renderCurrentPage()
    }
  }

  private func loadLocalPluginStatus() async {
    guard !chatOnlyEdition, installedServiceControlsAvailable(),
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runLauncher(launcher, arguments: ["local-mcp", "status"], capture: true) }.value
    localPluginStatus = result.0 == 0 ? try? JSONDecoder().decode(TelaLocalPluginStatus.self, from: result.1) : nil
    if localPluginStatus == nil { localPluginStatus = TelaLocalPluginStatus(source: "unavailable", profiles: []) }
  }

  private nonisolated static func runChatFolderCommand(_ launcher: String, _ args: [String]) -> (Int32, Data) {
    let process = Process(); process.executableURL = URL(fileURLWithPath:launcher); process.arguments = args
    let pipe = Pipe(); process.standardOutput = pipe; process.standardError = FileHandle.nullDevice
    process.standardInput = FileHandle.nullDevice
    do { try process.run(); let data = pipe.fileHandleForReading.readDataToEndOfFile(); process.waitUntilExit()
      return (process.terminationStatus, data.count <= 1_048_576 ? data : Data())
    } catch { return (1,Data()) }
  }
  private func loadChatFolders() async {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runChatFolderCommand(launcher,["chat","roots"]) }.value
    if !updateChatFolderStatus(result) { chatFoldersAvailable = false }
  }
  private func updateChatFolderStatus(_ result: (Int32, Data)) -> Bool {
    if result.0 == 0, let status = try? JSONDecoder().decode(TelaChatFolderStatus.self,from:result.1) {
      chatFolders = status.roots; chatFoldersApplied = status.applied; chatFoldersAvailable = true
      return true
    }
    return false
  }
  @objc private func chooseChatFolder() {
    guard !operationInProgress else { return }
    let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
    panel.message = telaText("Approve this folder and its subfolders for reading and editing through Tela Chat.")
    guard panel.runModal() == .OK, let path = panel.url?.path else { return }
    changeChatFolders(["chat","allow-root","--path",path])
  }
  @objc private func removeChatFolder(_ sender: NSButton) {
    guard !operationInProgress, chatFolders.indices.contains(sender.tag) else { return }
    let alert = NSAlert(); alert.messageText = telaText("Remove Chat access to this folder?")
    alert.informativeText = telaText("Apply Chat settings to remove access. Parent-folder permissions still apply.")
    alert.addButton(withTitle:telaText("Remove access")); alert.addButton(withTitle:telaText("Cancel"))
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    changeChatFolders(["chat","disallow-root","--path",chatFolders[sender.tag]])
  }
  @objc private func applyChatFolders() {
    guard !operationInProgress else { return }
    changeChatFolders(["chat","apply-roots"])
  }
  private func changeChatFolders(_ args: [String]) {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let applying = args.last == "apply-roots"
    changingChatFolders = true; chatFolderMessage = applying ? "Applying Chat settings…" : "Saving folder access…"; renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runChatFolderCommand(launcher,args) }.value
      let updated = updateChatFolderStatus(result)
      changingChatFolders = false
      if !updated { chatFolderMessage = "Couldn't change Chat settings. Refresh details and check logs." }
      else if applying && !chatFoldersApplied {
        chatFolderMessage = "Folder access is still pending. Finish any Chat work, then try again."
      } else { chatFolderMessage = "" }
      renderCurrentPage()
    }
  }

  func showUpdates() {
    selectedPage = .settings
    show()
    updateNavigation()
    renderCurrentPage()
    DispatchQueue.main.async { [weak self] in
      guard let section = self?.updatesSection else { return }
      section.scrollToVisible(section.bounds)
    }
  }

  func updatePresentationChanged() { if selectedPage == .settings { renderCurrentPage() } }

  @objc private func resumeUpdateRecovery() {
    guard !operationInProgress, let updater, updater.canResumeRecovery else { return }
    Task {
      await updater.resumeRecovery()
      await refreshCurrentPage()
    }
  }
  @objc private func checkForUpdates() { updater?.checkForUpdates(nil) }
  @objc private func setAutomaticUpdateChecks(_ sender: NSButton) { updater?.automaticallyChecksForUpdates = sender.state == .on; updatePresentationChanged() }
  @objc private func setAutomaticUpdateInstalls(_ sender: NSButton) { updater?.automaticallyInstallsUpdates = sender.state == .on }

  @objc private func openDiagnosticLogs() {
    let logs = home.appendingPathComponent(ProductIdentity.logsPath, isDirectory: true)
    if fileManager.fileExists(atPath: logs.path) { NSWorkspace.shared.open(logs) }
  }

  @objc private func openMaintenance() { launchMaintenance(arguments: []) }

  private func launchMaintenance(arguments: [String]) {
    guard !operationInProgress, let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    launchingMaintenance = true; renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["maintenance-open"] + arguments) }.value
      launchingMaintenance = false; renderCurrentPage()
      if result.0 != 0 {
        if !arguments.isEmpty {
          let alert = NSAlert(); alert.messageText = telaText("Couldn't open the update")
          alert.informativeText = telaText("Choose the package again or prepare a new update. Nothing was installed.")
          alert.addButton(withTitle: telaText("OK")); alert.runModal()
          return
        }
        let alert = NSAlert(); alert.messageText = telaText("Couldn't open Tela maintenance")
        alert.informativeText = telaText("This package may need updating, or its installed files couldn't be verified. Use a trusted extracted package for repair.")
        alert.addButton(withTitle: telaText("Choose repair package…")); alert.addButton(withTitle: telaText("Cancel"))
        if alert.runModal() == .alertFirstButtonReturn { openMaintenanceFromRepairPackage(launcher) }
      }
    }
  }

  private func openMaintenanceFromRepairPackage(_ launcher: String) {
    let package = NSOpenPanel(); package.canChooseFiles = true; package.canChooseDirectories = false; package.allowedContentTypes = [.applicationBundle]
    package.allowsMultipleSelection = false; package.message = telaText("Select a Tela app matching the installed version.")
    guard package.runModal() == .OK, let source = package.url else { return }
    launchingMaintenance = true; renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["maintenance-open", "--payload", source.path]) }.value
      launchingMaintenance = false; renderCurrentPage()
      if result.0 != 0 {
        let alert = NSAlert(); alert.messageText = telaText("Couldn't verify the repair package")
        alert.informativeText = telaText("Check its version and source. If Tela's launcher is missing too, use a separately extracted trusted installer. No changes were applied.")
        alert.addButton(withTitle: telaText("OK")); alert.runModal()
      }
    }
  }

  // All setup mutations use the verified installed launcher; the UI owns no config authority.
  nonisolated static func runLauncher(_ launcher: String, arguments: [String], input: Data? = nil,
                                               capture: Bool = false) -> (Int32, Data) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: launcher)
    process.arguments = arguments
    let output = Pipe()
    let stdin = Pipe()
    process.standardOutput = capture ? output : FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    process.standardInput = input == nil ? FileHandle.nullDevice : stdin
    do {
      try process.run()
      if let input {
        try stdin.fileHandleForWriting.write(contentsOf: input)
        try stdin.fileHandleForWriting.close()
      }
      let data = capture ? output.fileHandleForReading.readDataToEndOfFile() : Data()
      process.waitUntilExit()
      return (process.terminationStatus, data)
    } catch { return (1, Data()) }
  }

  private func loadBootstrapStatus() async {
    guard installedServiceControlsAvailable(), bootstrapState == "checking" || bootstrapState == "failed",
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runLauncher(launcher, arguments: ["bootstrap-status"], capture: true) }.value
    if result.0 == 0, let status = try? JSONDecoder().decode(TelaBootstrapStatus.self, from: result.1),
       ["missing", "configured"].contains(status.configuration),
       status.edition == nil || ["full", "chat"].contains(status.edition!) {
      bootstrapEdition = status.edition ?? "full"
      bootstrapState = status.configuration
      connectorURL = status.publicUrl
      connectorLocalPort = status.localPort
      connectorExposureKind = status.exposureKind
    } else { bootstrapState = "failed" }
    renderCurrentPage()
  }

  private func renderFirstUse() {
    guard let stack = detailStack else { return }
    if bootstrapState == "checking" {
      append(secondary("Checking your installation…"), to: stack)
      return
    }
    if bootstrapState == "failed" {
      let help = card("Setup needs attention")
      append(secondary("Couldn't verify the installation or existing settings. Your settings were preserved. Repair or update Tela before continuing."), to: help)
      help.addArrangedSubview(actionButton("Check again", action: #selector(refreshPage)))
      return
    }
    addRemoteConfigurationForm(to: card("Optional · Remote Web / Codex development"))
  }

  private func addRemoteConfigurationForm(to connection: NSStackView) {
    let endpoint = NSTextField(string: endpointDraft)
    endpoint.delegate = self
    endpoint.placeholderString = "https://your-server.example/mcp"
    append(endpoint, to: connection)
    endpointField = endpoint
    let picker = NSPopUpButton()
    for (value, title) in [("existing-https", "I already have an HTTPS route"), ("tailscale-funnel", "Use my Tailscale Funnel") ] {
      picker.addItem(withTitle: telaText(title))
      picker.lastItem?.representedObject = value
    }
    picker.selectItem(at: exposureDraft == "tailscale-funnel" ? 1 : 0)
    append(picker, to: connection)
    exposurePicker = picker
    append(secondary("Your HTTPS route must forward to Tela's local port. For Tailscale, install it and sign in first; use your device's HTTPS address with /mcp."), to: connection)
    let port = NSTextField(string: portDraft)
    port.delegate = self
    port.widthAnchor.constraint(equalToConstant: 90).isActive = true
    row("Local port", control: port, in: connection)
    portField = port
    let consent = NSButton(checkboxWithTitle: telaText("Allow authenticated remote access"), target: nil, action: nil)
    consent.state = consentDraft ? .on : .off
    append(consent, to: connection)
    exposureConsent = consent
    append(secondary("Remote clients must be approved with the owner password. Remote access remains off until enabled."), to: connection)
    let save = actionButton("Save Web connection", action: #selector(saveFirstUseConfiguration))
    save.isEnabled = !operationInProgress
    connection.addArrangedSubview(save)
    if savingConfiguration { append(secondary("Saving Tela settings…"), to: connection) }
    if let setupMessage { append(secondary(setupMessage), to: connection) }
  }

  func controlTextDidChange(_ notification: Notification) {
    renderAfterCompositionEdit()
  }

  func controlTextDidEndEditing(_ notification: Notification) {
    renderAfterCompositionEdit()
  }

  private func renderAfterCompositionEdit() {
    guard compositionRenderPending else { return }
    // AppKit may send the editing notification before it finishes the commit
    // or transfers first responder. Recheck at the normal render boundary.
    Task { @MainActor [weak self] in
      guard let self, self.compositionRenderPending else { return }
      self.renderCurrentPage()
    }
  }

  @objc private func saveFirstUseConfiguration() {
    guard !operationInProgress, bootstrapState == "missing",
          exposureConsent?.state == .on, let endpoint = endpointField?.stringValue,
          let port = Int(portField?.stringValue ?? ""),
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else {
      setupMessage = "Enter a connection address and local port, and confirm remote access."
      renderCurrentPage(); return
    }
    let exposure = exposurePicker?.selectedItem?.representedObject as? String ?? "existing-https"
    var settings: [String: Any] = ["kind": exposure, "publicUrl": endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
                                  "localPort": port, "authentication": "oauth", "allowUnauthenticatedPublicEndpoint": false]
    if exposure == "tailscale-funnel" { settings["tailscaleCli"] = "tailscale" }
    guard let input = try? JSONSerialization.data(withJSONObject: ["version": 1, "exposure": settings]) else { return }
    savingConfiguration = true
    setupMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["configure", "--stdin", "--if-missing"], input: input) }.value
      savingConfiguration = false
      bootstrapState = "checking"
      await loadBootstrapStatus()
      if result.0 == 0 {
        setupMessage = "Settings saved. Start Gateway and explicitly turn on remote access if needed."
      } else { setupMessage = "Couldn't save settings. Check the HTTPS address and port. Existing settings are never replaced by first-use setup." }
      renderCurrentPage()
      await refreshCurrentPage()
    }
  }

  @objc private func copyConnectionAddress() {
    guard let connectorURL else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(connectorURL, forType: .string)
  }

  @objc private func openOfficialDesktop() {
    let failed = { [weak self] in
      self?.localPluginMessage = "Couldn't open ChatGPT. Please try again."
      self?.renderCurrentPage()
    }
    guard let url = telaDefaultDesktopApplicationURL() else { failed(); return }
    openTelaDesktopApplication(at: url, activates: true) { error in
      if error != nil { Task { @MainActor in failed() } }
    }
  }

  @objc private func openLoginSetup(_ sender: NSButton) {
    guard let provider = sender.identifier?.rawValue else { return }
    var arguments = ["web", "connect", "--provider", provider]
    if sender.tag > 1 { arguments += ["--slot", String(sender.tag)] }
    openWebProfile(arguments, isSetup: true, connectedProvider: provider)
  }

  @objc private func openWebInspection(_ sender: NSButton) {
    guard let provider = sender.identifier?.rawValue else { return }
    openWebProfile(["web", "inspect", "--provider", provider, "--slot", String(sender.tag)])
  }

  @objc private func toggleWorkAdvanced() {
    showWorkAdvanced.toggle()
    renderCurrentPage()
  }

  @objc private func copyWorkFirstPrompt() {
    guard let firstPrompt = TelaWorkFirstPromptPresentation(
      enabledProviders: webConfig?.enabledProviders ?? [],
      preferredProvider: lastConnectedProvider
    ) else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(firstPrompt.prompt, forType: .string)
    workExampleCopiedMessage = "Example prompt copied."
    renderCurrentPage()
  }

  private func openWebProfile(_ arguments: [String], isSetup: Bool = false, connectedProvider: String? = nil) {
    guard !operationInProgress, let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    settingUp = true
    webProfileMessage = nil
    workExampleCopiedMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: arguments) }.value
      settingUp = false
      if result.0 != 0 {
        webProfileMessage = isSetup
          ? "Sign-in wasn’t completed. Finish active work and try again."
          : "Couldn’t open the profile. Finish active work and try again."
      }
      await refreshCurrentPage()
      if isSetup && result.0 == 0, let connectedProvider, webConfig?.isEnabled(connectedProvider) == true {
        lastConnectedProvider = connectedProvider
        renderCurrentPage()
      }
    }
  }

  private func loadWebCapacity() async {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "capacity"], capture: true) }.value
    webCapacity = result.0 == 0 ? try? JSONDecoder().decode(TelaWebCapacity.self, from: result.1) : nil
  }

  private static func decodeWebConfig(_ result: (Int32, Data)) -> TelaWebConfig? {
    guard result.0 == 0, let decoded = try? JSONDecoder().decode(TelaWebConfig.self, from: result.1),
          decoded.valid else { return nil }
    return decoded
  }

  private func loadWebConfig() async {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "config"], capture: true) }.value
    webConfig = Self.decodeWebConfig(result)
  }

  private func loadWebProfiles() async {
    guard let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "profiles"], capture: true) }.value
    webProfiles = result.0 == 0 ? try? JSONDecoder().decode(TelaWebProfiles.self, from: result.1) : nil
  }

  @objc private func toggleWebApprovalAutomation(_ sender: NSSwitch) {
    guard !operationInProgress, installedServiceControlsAvailable(), webConfig != nil,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else {
      renderCurrentPage(); return
    }
    let target = sender.state == .on ? "full_access" : "off"
    changingWebConfig = true
    webProfileMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "approval", "--set", target], capture: true) }.value
      changingWebConfig = false
      if result.0 != 0 {
        webProfileMessage = "Couldn’t update tool approval automation."
      }
      await loadWebConfig()
      renderCurrentPage()
    }
  }

  @objc private func disableWebProvider(_ sender: NSButton) {
    guard !operationInProgress, installedServiceControlsAvailable(),
          let provider = sender.identifier?.rawValue,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let name = TelaWorkFirstPromptPresentation.name(of: provider)
    let alert = NSAlert()
    alert.messageText = String(format: telaText("Turn off %@?"), name)
    alert.informativeText = String(format: telaText("Tela will stop delegating to %@. Saved sign-in and transcripts are kept. Connect again later to turn it back on."), name)
    alert.addButton(withTitle: telaText("Turn off"))
    alert.addButton(withTitle: telaText("Cancel"))
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    changingWebConfig = true
    webProfileMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "disable", "--provider", provider], capture: true) }.value
      changingWebConfig = false
      if result.0 != 0 {
        webProfileMessage = "Couldn’t turn off the provider."
      }
      await loadWebConfig()
      await loadWebProfiles()
      renderCurrentPage()
    }
  }

  @objc private func enableWebProvider(_ sender: NSButton) {
    guard !operationInProgress, installedServiceControlsAvailable(),
          let provider = sender.identifier?.rawValue,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    changingWebConfig = true
    webProfileMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: ["web", "enable", "--provider", provider], capture: true) }.value
      changingWebConfig = false
      if result.0 != 0 {
        webProfileMessage = "Couldn’t turn on the provider."
      }
      await loadWebConfig()
      await loadWebProfiles()
      await loadWebCapacity()
      renderCurrentPage()
    }
  }

  @objc private func toggleWebProfileEnabled(_ sender: NSButton) {
    guard !operationInProgress, installedServiceControlsAvailable(),
          let provider = sender.identifier?.rawValue,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let slot = sender.tag
    let listedRow = webProfiles?.profiles.first(where: { $0.providerId == provider && $0.profileSlot == slot })
    let currentlyOff = (listedRow?.profileEnabled ?? webConfig?.profileConfig(provider, slot: slot)?.enabled) == false
    if !currentlyOff {
      let name = TelaWorkFirstPromptPresentation.name(of: provider)
      let alert = NSAlert()
      alert.messageText = String(format: telaText("Turn off %@ Profile %d?"), name, slot)
      alert.informativeText = telaText("New delegations to this profile will be refused. Saved sign-in, cookies, transcripts, and active work are kept.")
      alert.addButton(withTitle: telaText("Turn off"))
      alert.addButton(withTitle: telaText("Cancel"))
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    let arguments = ["web", currentlyOff ? "enable" : "disable", "--provider", provider, "--slot", String(slot)]
    changingWebConfig = true
    webProfileMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: arguments, capture: true) }.value
      changingWebConfig = false
      if result.0 != 0 {
        webProfileMessage = "Couldn’t update the profile state."
      }
      await loadWebConfig()
      await loadWebProfiles()
      await loadWebCapacity()
      renderCurrentPage()
    }
  }

  @objc private func editWebProfileAlias(_ sender: NSButton) {
    guard !operationInProgress, installedServiceControlsAvailable(),
          let provider = sender.identifier?.rawValue,
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    let slot = sender.tag
    let existing = webProfiles?.profiles.first(where: { $0.providerId == provider && $0.profileSlot == slot })?.alias
      ?? webConfig?.profileAlias(provider, slot: slot) ?? ""
    let alert = NSAlert()
    alert.messageText = telaText("Profile label")
    alert.informativeText = telaText("Optional short label for this profile (leave blank to clear).")
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
    field.stringValue = existing
    alert.accessoryView = field
    alert.addButton(withTitle: telaText("Save"))
    alert.addButton(withTitle: telaText("Cancel"))
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    let trimmed = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    let arguments = trimmed.isEmpty
      ? ["web", "profiles", "--provider", provider, "--slot", String(slot), "--clear-alias"]
      : ["web", "profiles", "--provider", provider, "--slot", String(slot), "--set-alias", trimmed]
    changingWebConfig = true
    webProfileMessage = nil
    renderCurrentPage()
    Task {
      let result = await Task.detached { Self.runLauncher(launcher, arguments: arguments, capture: true) }.value
      changingWebConfig = false
      if result.0 != 0 {
        let detail = String(data: result.1, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        webProfileMessage = detail.isEmpty ? "Couldn’t update the profile label." : detail
      }
      await loadWebConfig()
      await loadWebProfiles()
      await loadWebCapacity()
      renderCurrentPage()
    }
  }

  // The installed login item owns startup; service registrations remain on demand.
  func startServicesAtLaunch() async {
    guard !chatOnlyEdition else { return }
    guard installedServiceControlsAvailable(),
          let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) else { return }
    // Local Chat is user-started when Web setup is absent; preserve explicit Stop across launches.
    let status = await Task.detached { Self.runLauncher(launcher, arguments: ["bootstrap-status"], capture: true) }.value
    guard status.0 == 0, let bootstrap = try? JSONDecoder().decode(TelaBootstrapStatus.self, from: status.1),
          bootstrap.configuration == "configured", bootstrap.edition != "chat" else { return }
    _ = await Task.detached { Self.runLauncher(launcher, arguments: ["services", "start", "--at-login"]) }.value
  }

  @objc private func startServices() { changeBackgroundServices(start: true) }
  @objc private func startLocalChat() { changeBackgroundServices(start: true, chatOnly: true) }
  @objc private func stopLocalChat() { changeBackgroundServices(start: false, chatOnly: true) }
  func startTelaFromMenu() {
    show()
    Task {
      await refreshCurrentPage()
      changeBackgroundServices(start: true, chatOnly: !webSetupConfigured)
    }
  }
  @objc private func stopServices() { changeBackgroundServices(start: false) }

  private func changeBackgroundServices(start: Bool, chatOnly: Bool = false) {
    guard !operationInProgress, installedServiceControlsAvailable() else { return }
    if !start {
      let alert = NSAlert()
      alert.alertStyle = .warning
      alert.messageText = telaText(chatOnly ? "Stop Tela Chat?" : "Stop Tela?")
      alert.informativeText = telaText(chatOnly
        ? "Finish running Chat commands before stopping."
        : "Finish any work before continuing.")
      alert.addButton(withTitle: telaText("Stop"))
      alert.addButton(withTitle: telaText("Cancel"))
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    changingServices = true
    serviceAction = chatOnly ? (start ? "Starting Tela Chat…" : "Stopping Tela Chat…") : start ? "Starting Tela…" : "Stopping Tela…"
    renderCurrentPage()
    let launcher = ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv)
    Task {
      let success = await Task.detached {
        guard let launcher else { return false }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: launcher)
        process.arguments = ["services", start ? "start" : "stop"] + (chatOnly ? ["chat"] : [])
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run(); process.waitUntilExit(); return process.terminationStatus == 0 }
        catch { return false }
      }.value
      changingServices = false
      serviceAction = nil
      if !success {
        let alert = NSAlert()
        alert.messageText = telaText("Some background services couldn't be changed")
        alert.informativeText = telaText("Refresh connection details to check their current state.")
        alert.addButton(withTitle: telaText("OK"))
        alert.runModal()
      }
      await refreshCurrentPage()
      renderCurrentPage()
      onPreferencesChanged?()
    }
  }

  func showWorkProfiles() {
    guard !chatOnlyEdition else { return }
    selectedPage = .work
    show()
    updateNavigation()
    detailScroll?.contentView.scroll(to: .zero)
  }

  @objc private func openWork() {
    guard !chatOnlyEdition else { return }
    selectedPage = .work
    updateNavigation()
    renderCurrentPage()
    detailScroll?.contentView.scroll(to: .zero)
    Task { await refreshCurrentPage() }
  }

  @objc private func selectPage(_ sender: NSButton) {
    guard let raw = sender.identifier?.rawValue,
          let page = ControlCenterPage(rawValue: raw), page != .work || !chatOnlyEdition else { return }
    selectedPage = page
    updateNavigation()
    renderCurrentPage()
    detailScroll?.contentView.scroll(to: .zero)
    Task { await refreshCurrentPage() }
  }

  @objc private func refreshPage() {
    Task { await refreshCurrentPage() }
  }
  private func descriptorURL(_ service: String) -> URL {
    runtimeServicesRoot.appendingPathComponent("\(service)/descriptor.json", isDirectory: false)
  }

  private func readDescriptor(_ service: String) throws -> ControlCenterServiceDescriptor? {
    guard service == "chat" || service == "gateway" else { return nil }
    let url = descriptorURL(service)
    guard fileManager.fileExists(atPath: url.path) else { return nil }
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    guard values.isRegularFile == true, values.isSymbolicLink != true else { throw NSError(domain: "TelaControlCenter", code: 1) }
    let value = try JSONDecoder().decode(ControlCenterServiceDescriptor.self, from: Data(contentsOf: url))
    guard value.service == service,
          let endpoint = URL(string: value.endpoint),
          endpoint.scheme == "http",
          ["127.0.0.1", "localhost", "::1"].contains(endpoint.host ?? ""),
          value.bearerToken.count >= 32 else { throw NSError(domain: "TelaControlCenter", code: 2) }
    return value
  }

  private func request(_ descriptor: ControlCenterServiceDescriptor, path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> Data {
    guard let base = URL(string: descriptor.endpoint), let url = URL(string: path, relativeTo: base) else {
      throw NSError(domain: "TelaControlCenter", code: 3)
    }
    var request = URLRequest(url: url)
    request.httpMethod = method
    if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    request.setValue("Bearer \(descriptor.bearerToken)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = TelaRequestBudget.seconds(path: path, method: method)
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      throw NSError(domain: "TelaControlCenter", code: 4)
    }
    return data
  }

  private func isRefreshPageSelected(_ page: ControlCenterPage) -> Bool {
    guard selectedPage == page else {
      refreshPageReadsSkipped = true
      return false
    }
    return true
  }

  private func loadRefreshIngressStatus(for page: ControlCenterPage) async -> ControlCenterIngressStatus? {
    guard page == .home, isRefreshPageSelected(page) else { return ingressStatus }
    if remoteSnapshot?.desiredAdmission == "blocked" { return nil }
    return await loadIngressStatus()
  }

  private func refreshCurrentPage() async {
    updater?.refreshRecoveryState()
    if let page = refreshingPage {
      let pageReadsComplete = await withCheckedContinuation { refreshWaiters.append($0) }
      if selectedPage != page || !pageReadsComplete { await refreshCurrentPage() }
      return
    }
    let page = selectedPage
    refreshingPage = page
    refreshPageReadsSkipped = false
    renderCurrentPage()
    defer {
      updater?.refreshRecoveryState()
      refreshingPage = nil
      renderCurrentPage()
      let waiters = refreshWaiters
      refreshWaiters.removeAll()
      for waiter in waiters { waiter.resume(returning: !refreshPageReadsSkipped) }
    }
    await loadBootstrapStatus()
#if !TELA_CHAT_GUI
    if page == .home && isRefreshPageSelected(page) { refreshGeminiProfiles() }
#endif
    if isRefreshPageSelected(page) { await loadRemoteStatus() }
    if page != .work && isRefreshPageSelected(page) { await loadLocalPluginStatus() }
    if page != .work && isRefreshPageSelected(page) { await loadChatFolders() }
    if page == .settings && isRefreshPageSelected(page) {
      await loadDiagnosticCaptureStatus()
    }
    async let gateway = serviceState("gateway")
    async let chat = serviceState("chat")
    async let ingress = loadRefreshIngressStatus(for: page)
    serviceStates = ["gateway": await gateway, "chat": await chat]
    ingressStatus = await ingress
    if page == .work && !chatOnlyEdition && isRefreshPageSelected(page) {
      await loadWebConfig()
      await loadWebProfiles()
      await loadWebCapacity()
    }
    if (try? TelaPreferencesStore.read(at: preferencesURL)) != nil {
      telaReloadUILanguage(at: preferencesURL)
      preferenceError = false
    } else {
      preferenceError = true
    }
  }

  private func serviceState(_ service: String) async -> String {
    do {
      guard let descriptor = try readDescriptor(service) else { return "Stopped" }
      let status = try JSONDecoder().decode(ControlCenterServiceStatus.self, from: await request(descriptor, path: "v1/status"))
      return status.service == service ? status.state.capitalized : "Unavailable"
    } catch { return "Unavailable" }
  }

  private func loadIngressStatus() async -> ControlCenterIngressStatus? {
    // Only Home presents the public check; other pages don't wait on it.
    guard selectedPage == .home else { return ingressStatus }
    return await readExternalConnectorStatus(publicTransport: window?.isVisible == true)
  }

  func readExternalConnectorStatus(publicTransport: Bool) async -> ControlCenterIngressStatus? {
    do {
      guard let descriptor = try readDescriptor("gateway") else { return nil }
      let value = try JSONDecoder().decode(ControlCenterIngressStatus.self, from: await request(descriptor, path: publicTransport ? "v1/ingress?public=1" : "v1/ingress"))
      guard value.contractVersion == 1,
            ["ready", "unavailable", "unconfigured"].contains(value.availability),
            !value.cause.isEmpty,
            !value.detail.isEmpty else { return nil }
      return value
    } catch { return nil }
  }

}
