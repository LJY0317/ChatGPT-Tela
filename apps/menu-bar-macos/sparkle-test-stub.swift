import Foundation
@MainActor public protocol SPUUpdaterDelegate: AnyObject {}
@MainActor public protocol SPUStandardUserDriverDelegate: AnyObject {}
@MainActor public final class SPUUpdater {
  public private(set) static weak var latestUserDriver: SPUStandardUserDriver?
  public private(set) static var startCount = 0
  public var automaticallyChecksForUpdates = false
  public var automaticallyDownloadsUpdates = false
  public var canCheckForUpdates = true
  public var sessionInProgress = false
  public init() {}
  public init(hostBundle: Bundle, applicationBundle: Bundle, userDriver: SPUStandardUserDriver,
              delegate: (any SPUUpdaterDelegate)?) { Self.latestUserDriver = userDriver }
  public func start() throws { Self.startCount += 1 }
  public func checkForUpdates() {}
}
@MainActor open class SPUStandardUserDriver {
  public init(hostBundle: Bundle, delegate: (any SPUStandardUserDriverDelegate)?) {}
  open func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {}
  open func showUpdateFound(with item: SUAppcastItem, state: SPUUserUpdateState,
                            reply: @escaping (SPUUserUpdateChoice) -> Void) {}
  open func dismissUpdateInstallation() {}
}
public enum SPUUserUpdateChoice { case install, dismiss, skip }
public enum SPUUserUpdateStage { case downloaded, installing }
public final class SUAppcastItem {
  public let versionString: String
  public let displayVersionString: String
  public init(versionString: String) {
    self.versionString = versionString
    self.displayVersionString = versionString
  }
}
public final class SPUUserUpdateState {
  public let stage: SPUUserUpdateStage
  public init(stage: SPUUserUpdateStage) { self.stage = stage }
}
