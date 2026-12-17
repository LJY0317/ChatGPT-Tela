#if canImport(TelaLocalization)
import TelaLocalization
#endif
import AppKit
import Foundation

private var telaMenuReopenNotification: Notification.Name {
#if TELA_CHAT_GUI
  return Notification.Name(ProductIdentity.macChatControlCenterBundleId + ".reopen")
#else
  return Notification.Name(ProductIdentity.macMenuBarBundleId + ".reopen")
#endif
}

private struct ServiceDescriptor: Decodable {
  let service: String
  let endpoint: String
  let bearerToken: String
}

private struct ServiceStatus: Decodable {
  let service: String
  let state: String
}

struct TelaPreferences: Codable {
  let version: Int
  var uiLanguage: String?
  var mcpDeviceName: String?
  var mcpLocalDeviceSuffix: Bool?
}

enum TelaPreferencesStore {
  static func read(at url: URL) throws -> TelaPreferences {
    guard FileManager.default.fileExists(atPath: url.path) else {
      return TelaPreferences(version: 1)
    }
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    guard values.isRegularFile == true, values.isSymbolicLink != true else {
      throw NSError(domain: "TelaPreferences", code: 1)
    }
    let value = try JSONDecoder().decode(TelaPreferences.self, from: Data(contentsOf: url))
    guard value.version == 1 else {
      throw NSError(domain: "TelaPreferences", code: 2)
    }
    return value
  }
}

private struct MenuSnapshot {
  let localChatState: String
  let start: TelaStartPresentation
}

@MainActor
final class TelaMenuBarController: NSObject, NSApplicationDelegate, NSMenuDelegate {
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    updater?.applicationShouldTerminate(sender) ?? .terminateNow
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    controlCenter.show()
    return true
  }
  private var startupReceiptURL: URL? {
    if let path = ProductIdentity.readEnv(ProductIdentity.menuBarReadyFileEnv) {
      return URL(fileURLWithPath: path)
    }
    guard Bundle.main.bundleIdentifier == ProductIdentity.macMenuBarBundleId else { return nil }
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent(ProductIdentity.menuBarReadyFile)
  }
  private var statusItem: NSStatusItem!
  private var statusMenu: NSMenu!
  private var connectionSpinner: NSProgressIndicator?
  private var connectionProgress: String?
  private var connectorWarningItem: NSMenuItem?
  private weak var updateRecoveryMenuItem: NSMenuItem?
  private var connectorCheck: Task<Void, Never>?
  private var snapshot: MenuSnapshot?
  private var menuOpen = false
  private var controlCenterRevealPending = false
  private var refreshing = false
  private var refreshGeneration = 0
  private var refreshAgain = false
  private let decisionUiSession = UUID().uuidString
  private let controlCenter = TelaControlCenterController()
#if TELA_CHAT_GUI
  private let updater: (any TelaUpdateController)? = nil
#else
  private let updater: (any TelaUpdateController)? = TelaSparkleUpdater()
#endif
  private let fileManager = FileManager.default
  private let home = FileManager.default.homeDirectoryForCurrentUser

  private var supportRoot: URL {
    home.appendingPathComponent(ProductIdentity.applicationSupportPath, isDirectory: true)
  }
  private var runtimeServicesRoot: URL {
    supportRoot.appendingPathComponent("runtime/services", isDirectory: true)
  }
  func applicationDidFinishLaunching(_ notification: Notification) {
    DistributedNotificationCenter.default().addObserver(self, selector: #selector(reopenInstalledMenu),
      name: telaMenuReopenNotification, object: nil)
    NSApp.setActivationPolicy(.accessory)
    controlCenter.onPreferencesChanged = { [weak self] in
      Task { await self?.refreshNow() }
    }
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = statusItem.button {
      if #available(macOS 11.0, *) {
        button.image = NSImage(systemSymbolName: "network", accessibilityDescription: ProductBrand.name)
      } else {
        button.title = "T"
      }
    }
    controlCenter.updater = updater
    updater?.changed = { [weak self] in
      guard let self else { return }
      self.updateConnectionProgress(self.connectionProgress)
      self.controlCenter.updatePresentationChanged()
    }
    updater?.recoveryCompleted = { [weak self] in Task { await self?.refreshNow() } }
    controlCenter.onConnectionProgressChanged = { [weak self] message in
      self?.updateConnectionProgress(message)
    }
    let menu = NSMenu()
    menu.autoenablesItems = false
    menu.delegate = self
    statusMenu = menu
    statusItem.menu = menu
    controlCenter.onWindowStateChanged = { [weak self] event in self?.recordMenuState(event) }
    rebuildMenu(loading: true)
    Task {
      if controlCenter.chatOnlyEdition { controlCenter.show() }
      else {
        if await updater?.start() == true { await controlCenter.startServicesAtLaunch() }
        await controlCenter.showFirstUseIfNeeded()
      }
      await refreshNow()
    }
    // Acknowledge menu launch. Service recovery and updater readiness settle separately.
    if let url = startupReceiptURL,
       let version = controlCenter.chatOnlyEdition
        ? ProductIdentity.readEnv(ProductIdentity.productVersionEnv)
        : Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
      do {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        let ready: [String: Any] = ["pid": Int(getpid()), "parentPid": Int(getppid()), "productVersion": version]
        try JSONSerialization.data(withJSONObject: ready).write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
      } catch {
        fputs("\(ProductBrand.name) menu bar could not acknowledge startup.\n", stderr)
      }
    }
  }

  @objc private func reopenInstalledMenu() { controlCenter.show() }

  private func updateConnectionProgress(_ message: String?) {
    connectionProgress = message
    guard let button = statusItem.button else { return }
    let visibleProgress = updater?.preparationStatus ?? message
    button.toolTip = visibleProgress ?? ProductBrand.name
    button.setAccessibilityLabel(visibleProgress.map { String(format: telaText("%@: %@"), ProductBrand.name, $0) }
      ?? (updater?.availableVersion == nil ? ProductBrand.name : String(format: telaText("%@, update available"), ProductBrand.name)))
    if visibleProgress != nil {
      if connectionSpinner == nil {
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isIndeterminate = true
        spinner.sizeToFit()
        spinner.setFrameOrigin(NSPoint(x: (button.bounds.width - spinner.frame.width) / 2,
                                      y: (button.bounds.height - spinner.frame.height) / 2))
        spinner.autoresizingMask = [.minXMargin, .maxXMargin, .minYMargin, .maxYMargin]
        button.addSubview(spinner)
        connectionSpinner = spinner
      }
      button.image = nil
      connectionSpinner?.startAnimation(nil)
    } else {
      connectionSpinner?.stopAnimation(nil)
      connectionSpinner?.removeFromSuperview()
      connectionSpinner = nil
      updateStatusIcon()
    }
    // Update existing row contents while tracking; keep the open menu's geometry stable.
    if menuOpen, let item = updateRecoveryMenuItem, let updater, !updater.needsUpdateRecovery {
      item.title = telaText("Check for Updates…")
      item.isEnabled = updater.canCheck
    }
    if !menuOpen { rebuildMenu(loading: snapshot == nil) }
  }

  func applicationWillTerminate(_ notification: Notification) {
    if let url = startupReceiptURL,
       let data = try? Data(contentsOf: url),
       let ready = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
       ready["pid"] as? Int == Int(getpid()) {
      try? FileManager.default.removeItem(at: url)
    }
  }

  func menuWillOpen(_ menu: NSMenu) {
    // A native menu owns tracking. Opening it must not activate unrelated product windows.
    updater?.refreshRecoveryState()
#if !TELA_CHAT_GUI
    controlCenter.refreshGeminiProfiles()
#endif
    rebuildMenu(loading: snapshot == nil)
    menuOpen = true
    recordMenuState("menu_open")
    Task { await refreshNow() }
    if controlCenter.webSetupConfigured {
      connectorCheck = Task { [weak self] in
        guard let self else { return }
        let status = await self.controlCenter.readExternalConnectorStatus(publicTransport: false)
        guard !Task.isCancelled, self.menuOpen, let item = self.connectorWarningItem else { return }
        if let warning = status?.warning {
          item.title = String(format: telaText("External connector disconnected · %@"), telaText(warning))
          item.isHidden = false
        }
      }
    }
  }

  func menuDidClose(_ menu: NSMenu) {
    connectorCheck?.cancel()
    connectorCheck = nil
    menuOpen = false
    // AppKit forbids rebuilding menu structure inside this callback. Defer until tracking ends.
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.menuOpen else { return }
      self.rebuildMenu(loading: self.snapshot == nil)
      self.recordMenuState("menu_closed")
    }
  }

  func applicationDidBecomeActive(_ notification: Notification) { recordMenuState("app_active") }
  func applicationDidResignActive(_ notification: Notification) { recordMenuState("app_inactive") }

  private func recordMenuState(_ event: String) {
    // Event-driven, bounded, local-only evidence: no window titles, other app identities or content.
    let evidence: [String: Any] = ["menuOpen": menuOpen,
      "uiSession": decisionUiSession,
      "appActive": NSApp.isActive, "ownAppFrontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier,
      "window": controlCenter.windowStateEvidence]
    recordMenuDiagnostic(event, fields: evidence, home: home)
  }

  private func descriptorURL(_ service: String) -> URL {
    runtimeServicesRoot.appendingPathComponent("\(service)/descriptor.json", isDirectory: false)
  }

  private func readDescriptor(_ service: String) throws -> ServiceDescriptor? {
    guard service == "chat" || service == "gateway" else { return nil }
    let url = descriptorURL(service)
    guard fileManager.fileExists(atPath: url.path) else { return nil }
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    guard values.isRegularFile == true, values.isSymbolicLink != true else {
      throw NSError(domain: "TelaMenuBar", code: 1)
    }
    let value = try JSONDecoder().decode(ServiceDescriptor.self, from: Data(contentsOf: url))
    guard value.service == service,
          let endpoint = URL(string: value.endpoint),
          endpoint.scheme == "http",
          ["127.0.0.1", "localhost", "::1"].contains(endpoint.host ?? ""),
          value.bearerToken.count >= 32 else {
      throw NSError(domain: "TelaMenuBar", code: 2)
    }
    return value
  }

  private func request(_ descriptor: ServiceDescriptor, path: String) async throws -> Data {
    guard let base = URL(string: descriptor.endpoint),
          let url = URL(string: path, relativeTo: base) else {
      throw NSError(domain: "TelaMenuBar", code: 3)
    }
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.setValue("Bearer \(descriptor.bearerToken)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = TelaRequestBudget.seconds(path: path, method: "GET")
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      throw NSError(domain: "TelaMenuBar", code: 4)
    }
    return data
  }

  private func inspectService(_ service: String) async -> String {
    do {
      guard let descriptor = try readDescriptor(service) else { return "Stopped" }
      let data = try await request(descriptor, path: "v1/status")
      let status = try JSONDecoder().decode(ServiceStatus.self, from: data)
      guard status.service == service else { return "Unavailable" }
      return status.state.capitalized
    } catch {
      return "Unavailable"
    }
  }

  private func inspect() async -> MenuSnapshot {
    async let gateway = inspectService("gateway")
    async let chat = inspectService("chat")
    let gatewayState = await gateway
    let chatState = await chat
    return MenuSnapshot(localChatState: chatState,
      start: TelaStartPresentation(webConfigured: controlCenter.webSetupConfigured,
        chatReady: chatState == "Ready", gatewayReady: gatewayState == "Ready"))
  }

  private func addDisabled(_ title: String, to menu: NSMenu) {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.isEnabled = false
    menu.addItem(item)
  }

  private func actionItem(_ title: String, action: Selector, keyEquivalent: String = "") -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: keyEquivalent)
    item.target = self
    return item
  }

  private func rebuildMenu(loading: Bool) {
    guard let menu = statusMenu else { return }
    updateRecoveryMenuItem = nil
    menu.removeAllItems()
    let computers = NSMenuItem(title: telaText("This Mac"), action: nil, keyEquivalent: "")
    let computerMenu = NSMenu(title: telaText("This Mac"))
    let localChat = snapshot.map { TelaLocalChatPresentation(serviceState: $0.localChatState).status } ?? telaText("Not checked")
    addDisabled(String(format: telaText("Local Chat: %@"), localChat), to: computerMenu)
    let warning = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    warning.isEnabled = false
    warning.isHidden = true
    connectorWarningItem = warning
    computers.submenu = computerMenu
    menu.addItem(computers)
    menu.addItem(.separator())
    menu.addItem(warning)
    if let connectionProgress {
      addDisabled(connectionProgress, to: menu)
    } else if loading || snapshot == nil {
      addDisabled(telaText("Checking status…"), to: menu)
    }
    if let snapshot {
      if snapshot.start.shouldOfferStart {
        let start = actionItem(snapshot.start.title, action: #selector(startTela))
        start.isEnabled = !controlCenter.connectionOperationInProgress
        menu.addItem(start)
      }
    }
    if !controlCenter.chatOnlyEdition {
      menu.addItem(actionItem(telaText("Open Work"), action: #selector(openWorkProfiles)))
    }
#if !TELA_CHAT_GUI
    if !controlCenter.chatOnlyEdition {
      let gemini = NSMenuItem(title: telaText("Gemini Web"), action: nil, keyEquivalent: "")
      let submenu = NSMenu(title: gemini.title)
      submenu.autoenablesItems = false
      for profile in controlCenter.geminiProfiles {
        if !submenu.items.isEmpty { submenu.addItem(.separator()) }
        addDisabled(profile.title, to: submenu)
        for line in controlCenter.geminiProfileSummary(profile).components(separatedBy: "\n") {
          addDisabled(line, to: submenu)
        }
        let setup = actionItem(telaText("Set up Gemini Profile"), action: #selector(openGeminiSetup(_:)))
        setup.tag = profile.slot
        setup.isEnabled = controlCenter.canSetUpGeminiProfile(profile.slot)
        submenu.addItem(setup)
      }
      gemini.submenu = submenu
      menu.addItem(gemini)
    }
#endif
    if let updater, updater.availableVersion != nil || updater.preparationStatus != nil || updater.recoveredPendingUpdate || updater.needsUpdateRecovery {
      menu.addItem(.separator())
      if let status = updater.preparationStatus {
        let item = NSMenuItem(title: status, action: nil, keyEquivalent: "")
        item.isEnabled = false
        menu.addItem(item)
      } else if updater.needsUpdateRecovery {
        let item = actionItem(telaText("Resume Recovery"), action: #selector(openUpdates))
        updateRecoveryMenuItem = item
        menu.addItem(item)
      } else {
        let item = actionItem(updater.recoveredPendingUpdate ? telaText("Review Update…") : telaText("Check for Updates…"), action: #selector(openUpdates))
        item.isEnabled = updater.canCheck
        if #available(macOS 14.4, *), let problem = updater.problem { item.subtitle = problem }
        menu.addItem(item)
      }
    }
    menu.addItem(.separator())
    menu.addItem(actionItem(telaText("Open Tela…"), action: #selector(openControlCenter), keyEquivalent: "o"))
    menu.addItem(actionItem(telaText("Quit Tela Menu"), action: #selector(quitMenuBar), keyEquivalent: "q"))
  }

  private func updateStatusIcon() {
    guard let base = NSImage(systemSymbolName: "network", accessibilityDescription: ProductBrand.name) else { return }
    guard updater?.availableVersion != nil else { statusItem.button?.image = base; return }
    let image = NSImage(size: NSSize(width: 20, height: 20), flipped: false) { rect in
      base.draw(in: NSRect(x: 0, y: 3, width: 17, height: 17))
      NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: nil)?
        .draw(in: NSRect(x: 11, y: 0, width: 9, height: 9))
      return true
    }
    image.isTemplate = true
    statusItem.button?.image = image
  }

  @objc private func openUpdates() {
    statusMenu.cancelTracking()
    guard let updater else { return }
    if updater.needsUpdateRecovery {
      DispatchQueue.main.async { [weak self] in self?.controlCenter.showUpdates() }
    } else {
      updater.checkForUpdates(nil)
    }
  }

  @objc private func startTela() {
    statusMenu.cancelTracking()
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.menuOpen else { return }
      self.controlCenter.startTelaFromMenu()
    }
  }

  @objc private func openWorkProfiles() {
    statusMenu.cancelTracking()
    DispatchQueue.main.async { [weak self] in self?.controlCenter.showWorkProfiles() }
  }

#if !TELA_CHAT_GUI
  @objc private func openGeminiSetup(_ sender: NSMenuItem) {
    let slot = sender.tag
    statusMenu.cancelTracking()
    DispatchQueue.main.async { [weak self] in
      self?.controlCenter.setUpGeminiProfile(slot: slot)
    }
  }
#endif

  @objc private func openControlCenter() {
    controlCenterRevealPending = true
    statusMenu.cancelTracking()
    // Finish the native menu tracking transaction before ordering another window.
    // A fixed delay or activation/focus restoration is neither needed nor appropriate.
    DispatchQueue.main.async { [weak self] in
      guard let self, self.controlCenterRevealPending, !self.menuOpen else { return }
      self.controlCenterRevealPending = false
      self.controlCenter.show()
    }
  }

  private func refreshNow() async {
    updater?.refreshRecoveryState()
    guard !refreshing else { refreshAgain = true; return }
    refreshing = true
    defer {
      refreshing = false
      updateConnectionProgress(connectionProgress)
      if refreshAgain { refreshAgain = false; Task { await refreshNow() } }
    }
    refreshGeneration += 1
    let generation = refreshGeneration
    let observed = await inspect()
    guard generation == refreshGeneration else { return }
    updater?.refreshRecoveryState()
    snapshot = observed
    if !menuOpen { rebuildMenu(loading: false) }
  }

  @objc private func quitMenuBar() {
    NSApp.terminate(nil)
  }
}

private struct TelaMissingAppRecovery: Decodable {
  let applicationPath: String
  let status: String

  @MainActor
  static func presentIfNeeded(in app: NSApplication) -> Bool {
    let files = FileManager.default
    let bundle = Bundle.main
    let installed = files.homeDirectoryForCurrentUser.appendingPathComponent(ProductIdentity.installedAppPath)
    guard bundle.bundleIdentifier == ProductIdentity.macMenuBarBundleId,
          !files.fileExists(atPath: installed.path),
          let launcher = bundle.url(forAuxiliaryExecutable: ProductIdentity.cli) else { return false }
    let source = ["--payload", bundle.bundleURL.path]
    let (code, data) = TelaControlCenterController.runLauncher(launcher.path,
        arguments: ["application-update", "review-source"] + source, capture: true)
    guard code == 0, let recovery = try? JSONDecoder().decode(Self.self, from: data) else { return false }

    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = telaText("Restore Tela?")
    switch recovery.status {
    case "restart-required":
      alert.informativeText = telaText("Restart your Mac, then open this copy of Tela again.")
      alert.addButton(withTitle: telaText("OK"))
    case "available":
      alert.informativeText = telaText("Restore the previous app. Your settings and files are kept.")
      alert.addButton(withTitle: telaText("Restore and Open"))
      alert.addButton(withTitle: telaText("Cancel"))
    default:
      alert.informativeText = telaText("This update needs manual recovery.")
      alert.addButton(withTitle: telaText("OK"))
    }
    guard alert.runModal() == .alertFirstButtonReturn, recovery.status == "available" else { return true }
    let (result, _) = TelaControlCenterController.runLauncher(launcher.path,
        arguments: ["application-update", "restore-source"] + source)
    if result == 0 {
      let (opened, _) = TelaControlCenterController.runLauncher("/usr/bin/open",
          arguments: ["-n", "-a", recovery.applicationPath])
      if opened == 0 { return true }
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: recovery.applicationPath)])
    }
    let failed = NSAlert()
    failed.messageText = result == 0 ? telaText("Open the restored Tela app in Finder.") : telaText("Couldn’t restore Tela.")
    failed.addButton(withTitle: telaText("OK"))
    failed.runModal()
    return true
  }
}

@main
struct TelaMenuBarMain {
  @MainActor
  static func main() {
#if TELA_CHAT_GUI
    let arguments = Array(CommandLine.arguments.dropFirst())
    if let result = telaChatControlCenterCommand(arguments, reopen: telaMenuReopenNotification) { exit(result) }
    // Only the installed launcher admits the directory package's GUI.
    guard arguments == ["--tela-chat-control-center"],
          ProductIdentity.readEnv(ProductIdentity.productEditionEnv) == "chat",
          ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) != nil else { exit(1) }
#else
    if CommandLine.arguments.dropFirst().first == "--tela-background-registration" {
      exit(TelaBackgroundRegistration.run(Array(CommandLine.arguments.dropFirst(2))))
    }
    // Finder/Spotlight launches inherit no launchd environment; resolve the same
    // installed product launcher used by the packaged menu admission path.
    if Bundle.main.bundleIdentifier == ProductIdentity.macMenuBarBundleId,
       ProductIdentity.readEnv(ProductIdentity.packagedLauncherExecutableEnv) == nil {
      if let launcher = Bundle.main.url(forAuxiliaryExecutable: ProductIdentity.cli) {
        setenv(ProductIdentity.packagedLauncherExecutableEnv, launcher.path, 0)
      }
    }
#endif
    let app = NSApplication.shared
#if !TELA_CHAT_GUI
    if TelaMissingAppRecovery.presentIfNeeded(in: app) { return }
#endif
    let instance = TelaMenuBarInstanceLock()
    do {
#if TELA_CHAT_GUI
      guard let ready = ProductIdentity.readEnv(ProductIdentity.menuBarReadyFileEnv) else { exit(1) }
      let acquired = try instance.acquire(at: URL(fileURLWithPath: ready).deletingLastPathComponent()
        .appendingPathComponent("chat-control-center.lock"))
#else
      let acquired = try instance.acquire()
#endif
      guard acquired else {
        DistributedNotificationCenter.default().post(name: telaMenuReopenNotification, object: nil)
        return
      }
    } catch {
      // Startup diagnostics never expose user paths or OS error payloads.
      fputs("\(ProductBrand.name) menu bar could not acquire its instance lock.\n", stderr)
      return
    }
    let delegate = TelaMenuBarController()
    app.delegate = delegate
    withExtendedLifetime(instance) { app.run() }
  }
}
