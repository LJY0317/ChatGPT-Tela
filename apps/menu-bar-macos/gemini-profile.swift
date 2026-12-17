#if !TELA_CHAT_GUI
#if canImport(TelaLocalization)
import TelaLocalization
#endif
import Foundation

/// Read-only projection of the Gemini setup record. It does not inspect cookies
/// or claim that a previously verified login or connector is still available.
struct TelaGeminiProfile: Equatable {
  enum SetupStatus: Equatable {
    case unchecked, unverified, verified, unavailable
  }

  let slot: Int
  let status: SetupStatus

  var title: String { String(format: telaText("Profile %d"), slot) }
  var summary: String {
    switch status {
    case .unchecked: return telaText("Not checked")
    case .unverified: return telaText("Login not verified")
    case .verified: return telaText("Saved setup: login verified")
    case .unavailable: return telaText("Status unavailable")
    }
  }
  var setupArguments: [String] {
    slot == 1
      ? ["web", "connect", "--provider", "gemini"]
      : ["web", "connect", "--provider", "gemini", "--slot", String(slot)]
  }
}

enum TelaGeminiProfileStore {
  private struct Record: Decodable {
    let version: Int
    let slot: Int
    let profileId: String
    let loginStatus: String
    let connectorStatus: String?
    let verifiedAt: String
  }

  static func read(homeDirectory: URL,
                   environment: [String: String] = ProcessInfo.processInfo.environment) -> [TelaGeminiProfile] {
    let root: URL
    if let path = ProductIdentity.readEnv(ProductIdentity.envPrefix + "PROFILE_ROOT", environment)?
      .trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty {
      root = path.hasPrefix("~/")
        ? homeDirectory.appendingPathComponent(String(path.dropFirst(2)), isDirectory: true)
        : URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
    } else {
      root = homeDirectory.appendingPathComponent(ProductIdentity.applicationSupportPath, isDirectory: true)
    }
    let directory = root.appendingPathComponent("gemini-profiles", isDirectory: true)
    let names: [String]
    do {
      names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    } catch {
      let nsError = error as NSError
      let missing = nsError.domain == NSCocoaErrorDomain &&
        [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(nsError.code)
      return [.init(slot: 1, status: missing ? .unverified : .unavailable)]
    }
    let slots = Set(names.compactMap { name -> Int? in
      guard name.hasPrefix("Profile"), name.hasSuffix(".json"),
            let slot = Int(name.dropFirst(7).dropLast(5)), (1...99).contains(slot),
            name == "Profile\(slot).json" else { return nil }
      return slot
    }).union([1])
    return slots.sorted().map { slot in
      let name = "Profile\(slot).json"
      guard names.contains(name) else { return .init(slot: slot, status: .unverified) }
      let url = directory.appendingPathComponent(name)
      do {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else {
          return .init(slot: slot, status: .unavailable)
        }
        let record = try JSONDecoder().decode(Record.self, from: Data(contentsOf: url))
        let connectorValid = record.connectorStatus == nil || record.connectorStatus == "user_confirmed"
        let verified = record.version == 1 && record.slot == slot && record.profileId == "Profile\(slot)-Gemini-Tela"
          && record.loginStatus == "signed_in" && connectorValid && !record.verifiedAt.isEmpty
        return .init(slot: slot, status: verified ? .verified : .unavailable)
      } catch {
        return .init(slot: slot, status: .unavailable)
      }
    }
  }
}
#endif
