// swift-tools-version: 5.9
import PackageDescription

let menuSources = ["menu-bar-main.swift", "background-registration.swift", "diagnostic-retention.swift", "single-instance.swift", "control-center.swift", "work-connection.swift", "gemini-profile.swift", "sparkle-update.swift"]
let maintenanceSources = ["maintenance.swift", "maintenance-main.swift"]
let auxiliaryFiles = ["desktop-open.test.ts", "build.ts", "diagnostic-retention.test.ts", "single-instance.test.ts", "sparkle-update.test.ts", "sparkle-recovered-abort.test.ts", "sparkle-test-stub.swift", "work-refresh-focus.test.ts", "work-refresh-focus-tests.swift", "work-connection-tests.swift", "localization.test.ts", "TelaLocalizations.bundle", "localization.swift"]
let package = Package(
  name: "TelaMenuBar",
  platforms: [.macOS(.v13)],
  products: [.executable(name: "tela-menu-bar", targets: ["TelaMenuBar"]), .executable(name: "tela-maintenance", targets: ["TelaMaintenance"])],
  dependencies: [.package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1")],
  targets: [
    .target(name: "TelaLocalization", path: ".",
      exclude: auxiliaryFiles.filter { $0 != "localization.swift" } + menuSources + maintenanceSources, sources: ["localization.swift"]),
    .executableTarget(name: "TelaMenuBar", dependencies: ["TelaLocalization", .product(name: "Sparkle", package: "Sparkle")],
      path: ".", exclude: auxiliaryFiles + maintenanceSources, sources: menuSources,
      linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("ServiceManagement"), .linkedFramework("CoreServices"), .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks", "-Xlinker", "-rpath", "-Xlinker", "@executable_path"])]),
    .executableTarget(name: "TelaMaintenance", dependencies: ["TelaLocalization"], path: ".", exclude: auxiliaryFiles + menuSources, sources: maintenanceSources,
      linkerSettings: [.linkedFramework("AppKit")])
  ]
)
