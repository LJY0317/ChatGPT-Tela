#if canImport(TelaLocalization)
import TelaLocalization
#endif
import AppKit
#if !TELA_CHAT_GUI
import Sparkle
#endif

@MainActor
protocol TelaUpdateController: AnyObject {
  var availableVersion: String? { get }
  var problem: String? { get }
  var recoveredPendingUpdate: Bool { get }
  var needsUpdateRecovery: Bool { get }
  var canResumeRecovery: Bool { get }
  var canCheck: Bool { get }
  var preparationStatus: String? { get }
  var automaticallyChecksForUpdates: Bool { get set }
  var automaticallyInstallsUpdates: Bool { get set }
  var changed: (() -> Void)? { get set }
  var recoveryCompleted: (() -> Void)? { get set }
  func start() async -> Bool
  func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply
  func resumeRecovery() async
  func refreshRecoveryState()
  func checkForUpdates(_ sender: Any?)
}

/// A profile clone can share the official bundle ID. Prefer the standard installation for slot 1.
func telaDefaultDesktopApplicationURL(applicationDirectories: [URL] = FileManager.default.urls(for: .applicationDirectory, in: .localDomainMask)
    + FileManager.default.urls(for: .applicationDirectory, in: .userDomainMask),
  registeredApplications: (String) -> [URL] = { NSWorkspace.shared.urlsForApplications(withBundleIdentifier: $0) }) -> URL? {
  let candidates = registeredApplications("com.openai.codex")
  for directory in applicationDirectories {
    let matches = candidates.filter { $0.deletingLastPathComponent().standardizedFileURL == directory.standardizedFileURL }
    if matches.count == 1 { return matches.first }
    if matches.count > 1 { return nil }
  }
  return nil
}

/// Standard Launch Services open/reopen; no Tela connection or profile mutation is involved.
func openTelaDesktopApplication(at url: URL, activates: Bool, completion: @escaping (Error?) -> Void) {
  let expected = url.standardizedFileURL.resolvingSymlinksInPath()
  if let running = NSWorkspace.shared.runningApplications.first(where: {
    $0.bundleURL?.standardizedFileURL.resolvingSymlinksInPath() == expected
  }) {
    let success = !activates || running.activate(options: [.activateAllWindows])
    recordMenuDiagnostic("desktop_open_existing", fields: ["success": success, "sameApplication": true, "activationPolicy": running.activationPolicy.rawValue])
    completion(success ? nil : NSError(domain: "TelaDesktopOpen", code: 2)); return
  }
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = activates
  // Profile clones share a bundle ID. Without a new instance Launch Services
  // can return a different running clone even when given this exact app URL.
  configuration.createsNewApplicationInstance = true
  NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
    let matches = app?.bundleURL?.standardizedFileURL.resolvingSymlinksInPath() == expected
    recordMenuDiagnostic("desktop_open_completed", fields: ["success": error == nil && matches,
      "appPresent": app != nil, "sameApplication": matches, "activationPolicy": app?.activationPolicy.rawValue ?? -1,
      "errorDomain": (error as NSError?)?.domain ?? "none", "errorCode": (error as NSError?)?.code ?? 0])
    completion(error ?? (matches ? nil : NSError(domain: "TelaDesktopOpen", code: 3)))
  }
}

enum TelaUpdateBlocked: LocalizedError, Equatable {
  case workNotReady

  var errorDescription: String? {
    telaText("Tela could not prepare its services for updating. Check service status and try again. Your conversations are kept.")
  }
}

#if !TELA_CHAT_GUI
@MainActor
final class TelaSparkleUserDriver: SPUStandardUserDriver {
  private var cancelInstaller: (() -> Void)?

  override func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
    cancelInstaller = { reply(.skip) }
    super.showReady(toInstallAndRelaunch: reply)
  }

  override func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState,
                                reply: @escaping (SPUUserUpdateChoice) -> Void) {
    if state.stage == .installing { cancelInstaller = { reply(.skip) } }
    super.showUpdateFound(with: appcastItem, state: state, reply: reply)
  }

  override func dismissUpdateInstallation() {
    cancelInstaller = nil
    super.dismissUpdateInstallation()
  }

  func cancelStagedInstallation() {
    let cancel = cancelInstaller
    cancelInstaller = nil
    cancel?()
  }
}

/// Sparkle owns all update transport, verification, replacement and standard presentation.
@MainActor
final class TelaSparkleUpdater: NSObject, SPUUpdaterDelegate, SPUStandardUserDriverDelegate, TelaUpdateController {
  private(set) var availableVersion: String?
  private(set) var problem: String?
  private(set) var recoveredPendingUpdate = false
  private(set) var needsUpdateRecovery = false
  private var finishingStartup = false
  private var startupRecoveryFailed = false
  var changed: (() -> Void)?
  var recoveryCompleted: (() -> Void)?
  private var pendingBuild: String?
  private var preparedBuild: String?
  private var preparingTermination = false
  private var idleObservation: UpdateIdleObservation?
  /// Sparkle's handler for an update it already downloaded and verified on its own.
  private var automaticInstall: (() -> Void)?
  private var automaticAttempt = false
  private var automaticRetry: Task<Void, Never>?
  private var preparationWindow: NSPanel?
  private var sparkle: SPUUpdater!
  private var userDriver: TelaSparkleUserDriver!
  private let updateJournalURL: URL

  init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
    updateJournalURL = homeDirectory.appendingPathComponent(ProductIdentity.applicationSupportPath)
      .appendingPathComponent("state/install/application-update-v1.json")
    super.init()
    userDriver = TelaSparkleUserDriver(hostBundle: .main, delegate: self)
    sparkle = SPUUpdater(hostBundle: .main, applicationBundle: .main, userDriver: userDriver, delegate: self)
  }

  var automaticallyChecksForUpdates: Bool {
    get { sparkle.automaticallyChecksForUpdates }
    set { sparkle.automaticallyChecksForUpdates = newValue }
  }

  /// Sparkle keeps this preference and turns it off together with automatic checks.
  var automaticallyInstallsUpdates: Bool {
    get { sparkle.automaticallyDownloadsUpdates }
    set { sparkle.automaticallyDownloadsUpdates = newValue }
  }

  var preparationStatus: String? {
    if finishingStartup && needsUpdateRecovery { return telaText("Recovering Tela…") }
    return preparingTermination ? telaText("Preparing update…") : idleObservation != nil || automaticInstall != nil ? telaText("Waiting to update…") : nil
  }
  var canResumeRecovery: Bool { needsUpdateRecovery && !finishingStartup }
  var canCheck: Bool { !finishingStartup && !startupRecoveryFailed && !preparingTermination && idleObservation == nil && automaticInstall == nil && (sparkle.canCheckForUpdates || sparkle.sessionInProgress) }
  func checkForUpdates(_ sender: Any?) { if canCheck { sparkle.checkForUpdates() } }

  private static func makePreparationWindow(waiting: Bool = false) -> NSPanel {
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 380, height: 110),
                        styleMask: [.titled], backing: .buffered, defer: false)
    panel.title = telaText("Updating Tela")
    panel.isReleasedWhenClosed = false
    let progress = NSProgressIndicator()
    progress.style = .spinning
    progress.isIndeterminate = true
    progress.controlSize = .small
    progress.sizeToFit()
    progress.setAccessibilityLabel(waiting ? telaText("Waiting to update") : telaText("Preparing update"))
    let title = NSTextField(labelWithString: waiting ? telaText("Waiting to update…") : telaText("Preparing update…"))
    title.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
    let detail = NSTextField(labelWithString: waiting ? telaText("Waiting for Tela services to be ready.") : telaText("Tela will restart automatically."))
    detail.textColor = .secondaryLabelColor
    let text = NSStackView(views: [title, detail])
    text.orientation = .vertical
    text.alignment = .leading
    let content = NSStackView(views: [progress, text])
    content.spacing = 16
    content.translatesAutoresizingMaskIntoConstraints = false
    panel.contentView!.addSubview(content)
    NSLayoutConstraint.activate([
      content.centerXAnchor.constraint(equalTo: panel.contentView!.centerXAnchor),
      content.centerYAnchor.constraint(equalTo: panel.contentView!.centerYAnchor),
    ])
    progress.startAnimation(nil)
    return panel
  }

  /// Resume ordinary startup only when no update restoration already chose the running services.
  func start() async -> Bool {
    guard !finishingStartup else { return false }
    finishingStartup = true
    changed?()
    defer { finishingStartup = false; changed?() }
    let result: (ready: Bool, restored: Bool, prepared: Bool, sourceRestoredFor: String?)
    do {
      result = try await lifecycle(["finish"])
    } catch {
      startupRecoveryFailed = true
      if error is TelaUpdateRecoveryPending { needsUpdateRecovery = true }
      problem = needsUpdateRecovery ? telaText("Resume recovery to restore Tela services.") : telaText("Tela recovery needs attention before updating.")
      return false
    }
    startupRecoveryFailed = false
    needsUpdateRecovery = false
    recoveredPendingUpdate = !result.ready && result.prepared
    startSparkle()
    return result.ready && !result.restored
  }

  private func startSparkle() {
    problem = recoveredPendingUpdate ? telaText("An update is pending.") : nil
    do {
      try sparkle.start()
    } catch {
      let reason = error as NSError
      NSLog("\(ProductBrand.name) updater startup failed: %@ (%ld)", reason.domain, reason.code)
      problem = recoveredPendingUpdate ? telaText("Can’t open the pending update.") : telaText("Updates are unavailable.")
    }
  }

  func refreshRecoveryState() {
    // Only a failed finish with a confirmed recovery journal can be settled
    // by its disappearance. A generic startup error needs its own resolution.
    guard needsUpdateRecovery, !finishingStartup else { return }
    do {
      _ = try FileManager.default.attributesOfItem(atPath: updateJournalURL.path)
      return
    } catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {
      // The launcher removes this journal after restoring the owned services.
    } catch { return }
    needsUpdateRecovery = false
    startupRecoveryFailed = false
    recoveredPendingUpdate = false
    startSparkle()
    changed?()
    recoveryCompleted?()
  }

  func resumeRecovery() async {
    guard canResumeRecovery else { return }
    // The journal restores the pre-update running services. Even if another
    // worker finished it in the meantime, never run ordinary startup here.
    _ = await start()
    if !startupRecoveryFailed { recoveryCompleted?() }
  }

  /// This is the ordinary AppKit termination veto; optional relaunch callbacks are not the work guard.
  func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
    let automatic = automaticAttempt
    automaticAttempt = false
    // Quitting also installs an update that Sparkle staged automatically.
    if automaticInstall != nil { idleObservation?.cancel(); idleObservation = nil; automaticRetry?.cancel() }
    guard idleObservation == nil else { return .terminateCancel }
    guard let build = pendingBuild else { return .terminateNow }
    guard !preparingTermination else { return .terminateLater }
    preparingTermination = true
    problem = nil
    if !automatic {
      preparationWindow = Self.makePreparationWindow()
      preparationWindow?.center()
      preparationWindow?.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
    }
    changed?()
    let started = ProcessInfo.processInfo.systemUptime
    NSLog("\(ProductBrand.name) update preparation started for build %@", build)
    prepareTermination(["prepare", "--target-build", build], build: build, app: app, started: started, automatic: automatic)
    return .terminateLater
  }

  private func prepareTermination(_ arguments: [String], build: String, app: NSApplication, started: TimeInterval, automatic: Bool) {
    // terminateLater runs a modal loop; Swift's main-actor task queue is not
    // serviced there. Run IPC off-main and return through that exact run loop.
    Task.detached {
      let result: Result<Void, Error>
      do { _ = try await self.lifecycle(arguments); result = .success(()) }
      catch { result = .failure(error) }
      RunLoop.main.perform(inModes: [.default, .modalPanel]) {
        MainActor.assumeIsolated {
          var failure: Error?
          if case .failure(let error) = result { failure = error }
          // Sparkle can abort while AppKit is waiting for the prepare reply.
          // Settle the reply before releasing termination or restoring services.
          guard self.pendingBuild == build else {
            self.preparingTermination = false
            app.reply(toApplicationShouldTerminate: false)
            if failure == nil { self.cancelPreparedUpdate(build: build) }
            self.changed?()
            return
          }
          self.preparationWindow?.close()
          self.preparationWindow = nil
          NSLog("\(ProductBrand.name) update preparation ended after %.3f seconds", ProcessInfo.processInfo.systemUptime - started)
          self.preparingTermination = failure == nil
          self.problem = failure is CancellationError || automatic ? nil : failure?.localizedDescription
          if failure == nil {
            self.preparedBuild = build
            self.recoveredPendingUpdate = false
          } else if self.automaticInstall != nil {
            // Work started after the last check. The staged update stays for the next quiet moment.
            self.retryAutomaticInstall()
          } else {
            self.pendingBuild = nil
            // AppKit's veto leaves the Sparkle installer staged for a later
            // process exit. Cancel the installer before returning to work.
            self.userDriver.cancelStagedInstallation()
          }
          app.reply(toApplicationShouldTerminate: failure == nil)
          self.changed?()
          if let error = failure, !(error is CancellationError), !automatic {
            let alert = NSAlert()
            alert.messageText = telaText("Update postponed")
            alert.informativeText = error.localizedDescription
            alert.addButton(withTitle: telaText("OK"))
            alert.runModal()
          }
        }
      }
    }
  }

  private nonisolated func lifecycle(_ arguments: [String], observation: UpdateIdleObservation? = nil) async throws -> (ready: Bool, restored: Bool, prepared: Bool, sourceRestoredFor: String?) {
    guard let launcher = Bundle.main.url(forAuxiliaryExecutable: ProductIdentity.cli) else {
      throw NSError(domain: "TelaUpdate", code: 1)
    }
    let payload = Bundle.main.bundleURL.path
    let outcome = await Task.detached { () -> (Int32, Data) in
      let task = observation?.process ?? Process()
      task.executableURL = launcher
      task.arguments = ["application-update"] + arguments + ["--payload", payload]
      let output = Pipe()
      // Only the read-only wait observes this UI's lifetime. When this UI
      // exits unexpectedly, its pipe closes and the observer can release its
      // pending readiness request without affecting user work.
      if observation != nil { task.standardInput = Pipe() }
      task.standardOutput = output
      task.standardError = FileHandle.standardError
      do {
        if let observation { try observation.start() } else { try task.run() }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        return (task.terminationStatus, data)
      } catch { return (1, Data()) }
    }.value
    let value = (try? JSONSerialization.jsonObject(with: outcome.1)) as? [String: Any]
    if arguments == ["finish"], outcome.0 != 0, value?["recoveryPending"] as? Bool == true {
      throw TelaUpdateRecoveryPending()
    }
    if let service = value?["blockedService"] as? String, ["chat", "gateway"].contains(service) {
      throw TelaUpdateBlocked.workNotReady
    }
    guard outcome.0 == 0, let value,
      value["ready"] as? Bool == true || value["prepared"] as? Bool == true else {
      throw NSError(domain: "TelaUpdate", code: 2,
        userInfo: [NSLocalizedDescriptionKey: telaText("Tela could not prepare its services for updating. Check service status and try again. Your conversations are kept.")])
    }
    return (value["ready"] as? Bool == true, value["restored"] as? Bool == true,
            value["prepared"] as? Bool == true, value["sourceRestoredFor"] as? String)
  }

  func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    availableVersion = item.displayVersionString
    changed?()
  }

  func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
    availableVersion = nil
    changed?()
  }

  nonisolated func standardUserDriverWillHandleShowingUpdate(_ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState) {
    let version = update.displayVersionString
    Task { @MainActor [weak self] in
      self?.availableVersion = version
      self?.changed?()
    }
  }

  /// Sparkle downloaded and verified this update by itself. Install it once nothing is running.
  func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
               immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
    availableVersion = item.displayVersionString
    pendingBuild = item.versionString
    automaticInstall = immediateInstallHandler
    installAutomaticallyWhenIdle()
    return true
  }

  private func installAutomaticallyWhenIdle() {
    guard let install = automaticInstall, idleObservation == nil, !preparingTermination else { return }
    let observation = UpdateIdleObservation()
    idleObservation = observation
    changed?()
    Task {
      let ready = (try? await lifecycle(["wait"], observation: observation)) != nil
      guard idleObservation === observation else { return }
      idleObservation = nil
      changed?()
      // Reopening the app would close a window someone is using.
      guard ready, !NSApp.windows.contains(where: { $0.isVisible && $0.styleMask.contains(.titled) }) else {
        retryAutomaticInstall()
        return
      }
      NSLog("\(ProductBrand.name) is idle; installing the downloaded update")
      automaticAttempt = true
      install()
    }
  }

  private func retryAutomaticInstall() {
    automaticRetry?.cancel()
    automaticRetry = Task { [weak self] in
      guard (try? await Task.sleep(nanoseconds: 15 * 60 * 1_000_000_000)) != nil else { return }
      self?.installAutomaticallyWhenIdle()
    }
  }

  /// Defer through Sparkle before it asks AppKit to terminate or launches replacement.
  func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
               untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
    if automaticAttempt { return false } // Already waited, without a window.
    let observation = UpdateIdleObservation()
    idleObservation = observation
    pendingBuild = item.versionString
    preparationWindow = Self.makePreparationWindow(waiting: true)
    preparationWindow?.center()
    preparationWindow?.makeKeyAndOrderFront(nil)
    changed?()
    NSLog("\(ProductBrand.name) update deferred by Sparkle; observing current work before invoking the install handler")
    Task {
      do { _ = try await lifecycle(["wait"], observation: observation) }
      catch { NSLog("\(ProductBrand.name) update idle observation ended; ordinary shutdown admission will decide: %@", error.localizedDescription) }
      guard idleObservation === observation else { return }
      idleObservation = nil
      preparationWindow?.close()
      preparationWindow = nil
      changed?()
      // Admission remains mandatory, including when this optional observation
      // is unavailable or new work was admitted after its last snapshot.
      NSLog("\(ProductBrand.name) update idle observation settled; invoking Sparkle install handler")
      installHandler()
    }
    return true
  }

  func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) { pendingBuild = item.versionString }

  func updater(_ updater: SPUUpdater, didAbortWithError error: Error) {
    // A newly created UI can encounter an unrelated Sparkle check failure.
    // It does not own a previous process's prepared service handoff.
    let abortedBuild = preparedBuild
    preparedBuild = nil
    idleObservation?.cancel()
    idleObservation = nil
    automaticInstall = nil
    automaticAttempt = false
    automaticRetry?.cancel()
    pendingBuild = nil
    if abortedBuild != nil { preparingTermination = false }
    preparationWindow?.close()
    preparationWindow = nil
    problem = error.localizedDescription
    changed?()
    if let abortedBuild { cancelPreparedUpdate(build: abortedBuild) }
  }

  private func cancelPreparedUpdate(build: String) {
    Task {
      do {
        _ = try await lifecycle(["cancel"])
        recoveredPendingUpdate = false
      }
      catch { problem = telaText("Tela recovery needs attention before updating.") }
      changed?()
    }
  }
}

private struct TelaUpdateRecoveryPending: Error {}

/// Cancellation owns only the read-only wait process, never a task or update worker.
private final class UpdateIdleObservation: @unchecked Sendable {
  let process = Process()
  private let lock = NSLock()
  private var cancelled = false

  func start() throws {
    lock.lock()
    defer { lock.unlock() }
    if cancelled { throw CancellationError() }
    try process.run()
  }

  func cancel() {
    lock.lock()
    defer { lock.unlock() }
    cancelled = true
    if process.isRunning { process.terminate() }
  }
}
#endif
