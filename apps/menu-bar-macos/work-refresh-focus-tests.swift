// Appended to a temporary copy of control-center.swift for fileprivate access.
// The real controller renders its own hidden panel; no application is activated.
extension TelaControlCenterController {
  func verifyLocalMcpPermissionSetup() -> Bool {
    selectedPage = .home
    bootstrapState = "configured"
    bootstrapEdition = "chat"
    buildWindow()
    guard let window, let content = window.contentView else { return false }
    var passed = true
    func check(_ condition: Bool, _ message: String) {
      print(condition ? "PASS " + message : "FAIL " + message)
      passed = passed && condition
    }
    func picker(_ view: NSView) -> NSPopUpButton? {
      if let popup = view as? NSPopUpButton, popup.action == #selector(changeLocalMcpPermission(_:)) { return popup }
      for child in view.subviews { if let popup = picker(child) { return popup } }
      return nil
    }
    func copyButtons(_ view: NSView) -> [NSButton] {
      if let button = view as? NSButton, button.action == #selector(copyLocalConfiguration) { return [button] }
      return view.subviews.flatMap { copyButtons($0) }
    }
    func response(_ args: [String], command: String = "/fixture/tela", status: Int32 = 0) -> (Int32, Data) {
      (status, try! JSONSerialization.data(withJSONObject: ["mcpServers": ["tela-local": ["command": command, "args": args, "env": ["FIXTURE": "omit"]]]]))
    }
    func copiedArgs(_ text: String?) -> [String]? {
      guard let text, let json = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
            let servers = json["mcpServers"] as? [String: Any], let server = servers["tela-local"] as? [String: Any],
            server.count == 2, server["command"] as? String == "/fixture/tela" else { return nil }
      return server["args"] as? [String]
    }
    guard let initial = picker(content) else { print("FAIL no local permission picker"); return false }
    check(initial.itemTitles == ["Full", "Files", "Read-only"].map(telaText) && initial.indexOfSelectedItem == 0
      && initial.isEnabled && copyButtons(content).count == 3, "Home exposes default Full beside all local copy actions")
    for (index, mode) in TelaLocalMcpPermission.allCases.enumerated() {
      guard let control = picker(content) else { return false }
      localDoctorMessage = "Local MCP configuration copied."
      control.selectItem(at: index)
      changeLocalMcpPermission(control)
      let flags = index == 0 ? [] : ["--permission", mode.rawValue]
      let expected = ["local-mcp"] + flags
      check(localMcpPermission == mode && mode.configArguments == ["local-mcp", "config"] + flags
        && copiedArgs(mode.copiedConfiguration(response(expected))) == expected, "copies exactly the selected launcher configuration: " + mode.rawValue)
      check(mode.copiedConfiguration(response(expected, command: "relative")) == nil
        && mode.copiedConfiguration(response(expected, status: 1)) == nil
        && mode.copiedConfiguration(response(expected + ["unexpected"])) == nil, "rejects malformed launcher responses: " + mode.rawValue)
      if index != 0 {
        check(localDoctorMessage == nil && mode.copiedConfiguration(response(["local-mcp"])) == nil,
          "restricted selection rejects Full fallback and clears stale copy status")
      }
      renderCurrentPage()
      check(picker(content)?.indexOfSelectedItem == index, "selection survives rerender: " + mode.rawValue)
    }
    selectedPage = .settings
    renderCurrentPage()
    check(picker(content)?.indexOfSelectedItem == 2 && copyButtons(content).count == 1,
      "Settings shares the selected read-only mode")
    localCommandBusy = true
    renderCurrentPage()
    check(picker(content)?.isEnabled == false && copyButtons(content).allSatisfy { !$0.isEnabled }, "copy and permission controls disabled during operation")
    if let control = picker(content) { control.selectItem(at: 0); changeLocalMcpPermission(control) }
    check(localMcpPermission == .readOnly, "busy action cannot change permission")
    localCommandBusy = false
    renderCurrentPage()
    if let control = picker(content) { control.selectItem(at: 0); changeLocalMcpPermission(control) }
    selectedPage = .home
    renderCurrentPage()
    check(localMcpPermission == .full && picker(content)?.indexOfSelectedItem == 0, "return to Full is shared and flag-free")
    check(!window.isVisible && !NSApp.isActive, "permission fixture does not activate the app")
    return passed
  }

  func verifyFourTabRemotePresentation() -> Bool {
    selectedPage = .remote
    bootstrapState = "configured"
    bootstrapEdition = "full"
    connectorURL = "https://example.invalid/mcp"
    connectorLocalPort = 18743
    connectorExposureKind = "existing-https"
    buildWindow()
    guard let window, !window.isVisible, let content = window.contentView else { return false }
    var passed = true
    func check(_ condition: Bool, _ message: String) {
      print(condition ? "PASS " + message : "FAIL " + message)
      passed = passed && condition
    }
    func containsLabel(_ view: NSView, _ text: String) -> Bool {
      if let field = view as? NSTextField, field.stringValue == text { return true }
      return view.subviews.contains { containsLabel($0, text) }
    }
    func remoteSwitch(_ view: NSView) -> NSSwitch? {
      if let toggle = view as? NSSwitch, toggle.action == #selector(toggleRemoteAccess(_:)) { return toggle }
      for child in view.subviews { if let toggle = remoteSwitch(child) { return toggle } }
      return nil
    }
    func snapshot(_ policy: String, _ admission: String, _ observed: String, _ applied: Bool,
                  _ transport: String, _ route: String, configured: Bool = true,
                  configuration: String? = nil, auth: String? = nil) -> TelaRemoteAccessSnapshot {
      TelaRemoteAccessSnapshot(contractVersion: 1, authentication: auth ?? (configured ? "none" : "unconfigured"),
        configurationState: configuration ?? (configured ? "configured" : "unconfigured"),
        policy: policy, endpointConfigured: configured, desiredAdmission: admission, observedAdmission: observed,
        applied: applied, transportState: transport, routeState: route)
    }
    check(ControlCenterPage.allCases.map { $0.rawValue } == ["Home", "Remote access", "Work", "Settings"] &&
      navigationButtons.count == 4 && ControlCenterPage.settings.symbol == "gearshape", "four adjacent tabs and settings gear")
    check(navigationButtons[.remote]?.keyEquivalent == "2" && navigationButtons[.settings]?.keyEquivalent == ",", "keyboard navigation")
    let scenarios: [(TelaRemoteAccessSnapshot, String, NSControl.StateValue?)] = [
      (snapshot("legacy-enabled", "allowed", "allowed", true, "listening", "present"), "Open without sign-in", .on),
      (snapshot("disabled", "blocked", "blocked", true, "draining", "present"), "Turning off…", nil),
      (snapshot("disabled", "blocked", "blocked", true, "closing", "present"), "Turning off…", nil),
      (snapshot("disabled", "blocked", "blocked", true, "not-listening", "absent"), "Off", .off),
      (snapshot("disabled", "blocked", "blocked", true, "not-listening", "external"), "Off", .off),
      (snapshot("disabled", "blocked", "blocked", true, "not-listening", "preserved"), "Off", .off),
      (snapshot("disabled", "blocked", "blocked", true, "not-listening", "unknown"), "Off not confirmed", nil),
      (snapshot("disabled", "blocked", "blocked", true, "cleanup-failed", "preserved"), "Off not confirmed", nil),
      (snapshot("disabled", "blocked", "unknown", false, "unknown", "unknown"), "Off not confirmed", nil),
      (snapshot("disabled", "blocked", "allowed", false, "listening", "present"), "Off not confirmed", nil),
      (snapshot("enabled", "allowed", "allowed", true, "starting", "unknown"), "Turning on…", nil),
      (snapshot("enabled", "allowed", "allowed", true, "start-failed", "unknown"), "Could not turn on", nil),
      (snapshot("invalid", "blocked", "blocked", true, "not-listening", "absent"), "Remote settings need repair", nil),
      (snapshot("legacy-enabled", "blocked", "unknown", false, "unconfigured", "unconfigured", configured: false), "Not configured", nil),
      (snapshot("legacy-enabled", "blocked", "unknown", false, "unknown", "unknown", configured: false), "Not configured · closure unverified", nil),
      (snapshot("disabled", "blocked", "blocked", false, "not-listening", "absent"), "Off not confirmed", nil),
    ]
    for (snapshot, text, switchState) in scenarios {
      remoteSnapshot = snapshot
      renderCurrentPage()
      content.layoutSubtreeIfNeeded()
      let toggle = remoteSwitch(content)
      check(snapshot.stateLabel == text && containsLabel(content, telaText(text)) &&
        toggle?.state == switchState, "remote presentation: " + text)
      if let toggle { check(toggle.isEnabled, "verified switch is interactive") }
      check(!window.isVisible && !NSApp.isActive, "render does not activate the hidden panel")
    }
    let failed = snapshot("enabled", "allowed", "allowed", true, "start-failed", "unknown")
    check(failed.canEnable && failed.canDisable, "failed start permits retry or explicit disable")
    check(!snapshot("disabled", "blocked", "blocked", true, "draining", "present").canEnable, "cannot enable while draining")
    let paused = ControlCenterIngressStatus(publicAvailability: nil, contractVersion: 1, availability: "unavailable",
      cause: "remote-mcp-tools-paused", detail: "paused", exposureKind: nil, externalClientReachability: nil)
    check(paused.warning == nil, "intentional remote pause is not a connectivity error")
    check(Self.decodeRemoteStatus((1, Data())) == nil, "failed command has no fabricated status")
    check(Self.decodeRemoteStatus((0, Data("{}".utf8))) == nil, "malformed status is unavailable")
    bootstrapEdition = "chat"
    remoteSnapshot = snapshot("disabled", "blocked", "blocked", true, "not-listening", "absent")
    renderCurrentPage()
    check(containsLabel(content, telaText("Off")) && remoteSwitch(content)?.state == .off &&
      !containsLabel(content, telaText("Work uses this connection for tool requests. Turning it off can affect running Work.")), "Tela Chat supports remote access without Work")
    remoteSnapshot = snapshot("disabled", "blocked", "unknown", false, "unknown", "unknown")
    serviceStates["gateway"] = "Stopped"
    renderCurrentPage()
    check(containsLabel(content, telaText("Off not confirmed")) && remoteSwitch(content) == nil, "stopped Gateway does not fabricate Off")
    selectedPage = .work
    renderCurrentPage()
    check(containsLabel(content, telaText("Work is not included in this installation.")), "Chat-only Work has no controls")
    selectedPage = .home
    renderCurrentPage()
    check(containsLabel(content, telaText("Local folders")) && containsLabel(content, telaText("App connection not tested")), "Home contains actual local folders and honest host status")
    selectedPage = .settings
    renderCurrentPage()
    check(containsLabel(content, telaText("Installation components")) && containsLabel(content, telaText("Planned")), "Settings exposes planned options without fake actions")
    return passed
  }
  func verifyRefreshComposition(unmarkOnly: Bool = false, onRemote: Bool = false) async -> Bool {
    selectedPage = onRemote ? .remote : .work
    bootstrapState = "missing"
    if !onRemote { showWorkAdvanced = true }
    buildWindow()
    guard let w = window, !w.isVisible, let field = endpointField,
          w.makeFirstResponder(field), let editor = field.currentEditor() as? NSTextView,
          w.firstResponder === editor else { print("hidden field editor unavailable"); return false }
    let input: NSTextInputClient = editor
    editor.string = "prepost"
    editor.setSelectedRange(NSRange(location: 3, length: 0))
    input.setMarkedText("한글", selectedRange: NSRange(location: 1, length: 1),
                        replacementRange: NSRange(location: NSNotFound, length: 0))
    let marked = NSRange(location: 3, length: 2)
    let selection = NSRange(location: 4, length: 1)
    guard input.hasMarkedText(), input.markedRange() == marked,
          input.selectedRange() == selection, editor.string == "pre한글post" else {
      print("composition unavailable: marked=\(input.hasMarkedText()) range=\(input.markedRange()) selection=\(input.selectedRange()) text=\(editor.string)")
      return false
    }
    print("PASS initial actual field-editor composition")
    await refreshCurrentPage()
    guard let next = endpointField, let replacement = next.currentEditor() as? NSTextView,
          w.firstResponder === replacement else { print("FAIL refreshed field editor unavailable"); return false }
    let nextInput: NSTextInputClient = replacement
    guard next === field && replacement === editor && nextInput.hasMarkedText() && nextInput.markedRange() == marked
      && nextInput.selectedRange() == selection && replacement.string == "pre한글post"
      && !w.isVisible && !NSApp.isActive else { print("FAIL marked editor preserved"); return false }
    print("PASS marked editor identity, text and selection preserved")
    setupMessage = "Latest fixture status"
    renderCurrentPage()
    guard compositionRenderPending else { print("FAIL refresh was not deferred"); return false }
    if unmarkOnly { input.unmarkText() }
    else { input.insertText("한글", replacementRange: NSRange(location: NSNotFound, length: 0)) }
    let committedSelection = input.selectedRange()
    // Wait for AppKit's editing callback to finish and the deferred main-actor render.
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
    guard !input.hasMarkedText(), !compositionRenderPending, let committed = endpointField, committed !== field,
          committed.stringValue == "pre한글post", committed.currentEditor() === w.firstResponder,
          (committed.currentEditor() as? NSTextView)?.selectedRange() == committedSelection else {
      print("FAIL committed composition did not release refresh: pending=\(compositionRenderPending) marked=\(input.hasMarkedText()) replaced=\(endpointField !== field)")
      return false
    }
    func containsStatus(_ view: NSView) -> Bool {
      if let label = view as? NSTextField, label.stringValue == "Latest fixture status" { return true }
      return view.subviews.contains(where: containsStatus)
    }
    guard let content = w.contentView, containsStatus(content) else { print("FAIL latest status not rendered"); return false }
    print("PASS \(unmarkOnly ? "unmarkText" : "insertText") renders latest status and preserves draft, selection and focus")
    guard let active = committed.currentEditor() as? NSTextView else { return false }
    active.setMarkedText("다", selectedRange: NSRange(location: 1, length: 0),
                         replacementRange: NSRange(location: NSNotFound, length: 0))
    guard active.hasMarkedText() else { print("FAIL navigation fixture composition"); return false }
    renderCurrentPage()
    guard compositionRenderPending, let settings = navigationButtons[.settings] else { return false }
    selectPage(settings)
    guard selectedPage == .settings, endpointField == nil, !compositionRenderPending,
          !w.isVisible, !NSApp.isActive else { print("FAIL explicit page navigation"); return false }
    print("PASS explicit page navigation during composition")
    return true
  }

  func verifyRefreshFocus() async -> Bool {
    selectedPage = .work
    bootstrapState = "missing"
    showWorkAdvanced = true
    buildWindow()
    guard let w = window, !w.isVisible else { print("hidden panel unavailable"); return false }
    w.contentView?.layoutSubtreeIfNeeded()
    var passed = true
    func check(_ condition: Bool, _ label: String) {
      print(condition ? "PASS " + label : "FAIL " + label)
      passed = passed && condition
    }
    for endpoint in [true, false] {
      guard let field = endpoint ? endpointField : portField,
            w.makeFirstResponder(field), let editor = field.currentEditor() as? NSTextView,
            w.firstResponder === editor else { print("field editor unavailable"); return false }
      let text = endpoint ? "https://fixture.invalid/unfinished" : "187432"
      let range = NSRange(location: 1, length: 3)
      editor.string = text
      editor.setSelectedRange(range)
      check(editor.string == text && editor.selectedRange() == range, "initial editor selection")
      await refreshCurrentPage()
      guard let next = endpoint ? endpointField : portField else { print("missing field"); return false }
      check(next.stringValue == text, "draft text")
      check(next.currentEditor() != nil && w.firstResponder === next.currentEditor(), "field first responder")
      check((next.currentEditor() as? NSTextView)?.selectedRange() == range, "text selection")
    }
    bootstrapState = "configured"
    webCapacity = try! JSONDecoder().decode(TelaWebCapacity.self, from: Data("""
      {"profiles":[
        {"providerId":"chatgpt","profileSlot":2,"active":1,"brokerState":"running"},
        {"providerId":"gemini","profileSlot":3,"active":0,"brokerState":"running","inspectActive":true},
        {"providerId":"claude","profileSlot":4,"active":null,"brokerState":"unavailable"}
      ]}
      """.utf8))
    renderCurrentPage()
    guard let content = w.contentView else { return false }
    func buttons(_ view: NSView) -> [NSButton] {
      (view as? NSButton).map { [$0] } ?? view.subviews.flatMap(buttons)
    }
    let profileButtons = buttons(content)
    for (provider, slot) in [("chatgpt", 2), ("gemini", 3), ("claude", 4), ("ai-studio", 1)] {
      let controls = profileButtons.filter { $0.identifier?.rawValue == provider && $0.tag == slot }
      check(controls.contains { $0.action == #selector(openLoginSetup(_:)) } &&
        controls.contains { $0.action == #selector(openWebInspection(_:)) }, "independent profile controls: " + provider)
    }
    check(webCapacity?.profiles.map(\.status) == ["In use", "In use", "Status unavailable"],
      "capacity reflects active delegation and inspection without inventing availability")
    check(!w.isVisible && !NSApp.isActive, "panel remains hidden and app inactive")
    return passed
  }

  func verifyWorkOnboardingControls() -> Bool {
    selectedPage = .work
    bootstrapState = "configured"
    bootstrapEdition = "full"
    webConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
      {"approvalAutomation":"full_access","enabledProviders":[],"providers":{
        "chatgpt":{"enabled":false,"mode":"chat","concurrency":2},
        "gemini":{"enabled":false,"mode":"task","concurrency":2},
        "ai-studio":{"enabled":false,"mode":"playground","concurrency":2},
        "claude":{"enabled":false,"mode":"chat","concurrency":2}
      }}
      """.utf8))
    buildWindow()
    guard let w = window, !w.isVisible, let content = w.contentView else { return false }
    var passed = true
    func check(_ condition: Bool, _ label: String) {
      print(condition ? "PASS " + label : "FAIL " + label)
      passed = passed && condition
    }
    func switches(_ view: NSView) -> [NSSwitch] {
      (view as? NSSwitch).map { [$0] } ?? view.subviews.flatMap(switches)
    }
    func popups(_ view: NSView) -> [NSPopUpButton] {
      (view as? NSPopUpButton).map { [$0] } ?? view.subviews.flatMap(popups)
    }
    func buttons(_ view: NSView) -> [NSButton] {
      (view as? NSButton).map { [$0] } ?? view.subviews.flatMap(buttons)
    }
    func containsText(_ view: NSView, _ text: String) -> Bool {
      if let field = view as? NSTextField, field.stringValue == text { return true }
      return view.subviews.contains { containsText($0, text) }
    }
    let initialSwitches = switches(content)
    check(initialSwitches.count == 1 && initialSwitches[0].action == #selector(toggleWebApprovalAutomation(_:))
      && initialSwitches[0].state == .on, "fresh install shows one ON tool approval switch")
    check(popups(content).isEmpty, "Work page adds no timing or permission-strength popups")
    check(containsText(content, telaText("Delegate to another AI")), "Work page uses consumer title")
    check(containsText(content, telaText("AI connections")), "Work page uses consumer AI connections heading")
    check(containsText(content, telaText("File and command tools")), "Work page uses consumer tools heading")
    check(containsText(content, telaText("Auto-approve tool requests")), "Work page labels auto-approval switch")
    check(containsText(content, telaText("Optional: sign-in alone works for chat. Connect Tela Remote MCP in Gemini web only if you also want file or command tools (Tela Local MCP is only for local apps, not Gemini web).")),
      "Work page distinguishes Gemini web Tela Remote MCP from Tela Local MCP")
    check(!containsText(content, telaText("Try your first request")), "fresh install hides first prompt example before any provider connects")
    check(!containsText(content, telaText("Tasks at the same time")), "default Work screen keeps concurrency diagnostics inside Advanced")
    check(!containsText(content, telaText("Profiles and inspection")), "default Work screen keeps profile slots and inspection inside Advanced")
    let initialButtons = buttons(content)
    check(initialButtons.filter { $0.action == #selector(disableWebProvider(_:)) }.isEmpty,
      "fresh install has no Turn off buttons while all providers are disabled")
    check(initialButtons.filter { $0.action == #selector(openWebInspection(_:)) }.isEmpty,
      "default Work screen hides Inspect buttons until Advanced is opened")
    check(initialButtons.filter { $0.action == #selector(refreshPage) }.isEmpty,
      "default Work screen hides manual Refresh status until Advanced is opened")
    check(initialButtons.filter { $0.action == #selector(openLoginSetup(_:)) }.allSatisfy { $0.title == telaText("Connect…") },
      "disabled providers present Connect…")

    webConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
      {"approvalAutomation":"off","enabledProviders":["gemini"],"providers":{
        "chatgpt":{"enabled":false,"mode":"chat","concurrency":2},
        "gemini":{"enabled":true,"mode":"task","concurrency":2},
        "ai-studio":{"enabled":false,"mode":"playground","concurrency":2},
        "claude":{"enabled":false,"mode":"chat","concurrency":2}
      }}
      """.utf8))
    lastConnectedProvider = "gemini"
    renderCurrentPage()
    let updatedSwitches = switches(content)
    check(updatedSwitches.count == 1 && updatedSwitches[0].state == .off, "explicit off renders approval switch OFF")
    let updatedButtons = buttons(content)
    let disableButtons = updatedButtons.filter { $0.action == #selector(disableWebProvider(_:)) }
    check(disableButtons.count == 1 && disableButtons[0].identifier?.rawValue == "gemini",
      "only connected provider shows Turn off…")
    check(updatedButtons.filter { $0.action == #selector(openLoginSetup(_:)) && $0.identifier?.rawValue == "gemini" }
      .allSatisfy { $0.title == telaText("Sign in again…") }, "connected provider shows Sign in again…")
    check(updatedButtons.filter { $0.action == #selector(openLoginSetup(_:)) && $0.identifier?.rawValue == "chatgpt" }
      .allSatisfy { $0.title == telaText("Connect…") }, "disconnected provider keeps Connect…")
    check(containsText(content, telaText("Try your first request")), "connected provider reveals copyable first request section")
    check(containsText(content, "Ask Gemini to review this plan and point out anything missing."), "first request example names the connected provider")
    check(updatedButtons.contains { $0.action == #selector(copyWorkFirstPrompt) && $0.title == telaText("Copy example") },
      "first request section provides Copy example without auto-send")
    if let toggle = updatedButtons.first(where: { $0.action == #selector(toggleWorkAdvanced) }) {
      toggleWorkAdvanced()
      check(showWorkAdvanced && containsText(content, telaText("Tasks at the same time"))
        && containsText(content, telaText("Profiles and inspection")),
        "expanding Advanced reveals concurrency and profile inspection")
      check(buttons(content).contains { $0.action == #selector(openWebInspection(_:)) }
        && buttons(content).contains { $0.action == #selector(refreshPage) },
        "expanding Advanced reveals Inspect and Refresh controls")
      webConfig = try! JSONDecoder().decode(TelaWebConfig.self, from: Data("""
        {"approvalAutomation":"off","enabledProviders":["chatgpt"],"providers":{
          "chatgpt":{"enabled":true,"mode":"chat","concurrency":2,"profiles":{"2":{"enabled":false,"alias":"Work"}}},
          "gemini":{"enabled":false,"mode":"task","concurrency":2},
          "ai-studio":{"enabled":false,"mode":"playground","concurrency":2},
          "claude":{"enabled":false,"mode":"chat","concurrency":2}
        }}
        """.utf8))
      webProfiles = try! JSONDecoder().decode(TelaWebProfiles.self, from: Data("""
        {"profiles":[
          {"providerId":"chatgpt","profileSlot":1,"present":true,"providerEnabled":true,"enabled":true,"effectiveState":"enabled","concurrency":2},
          {"providerId":"chatgpt","profileSlot":2,"alias":"Work","present":true,"providerEnabled":true,"profileEnabled":false,"enabled":false,"effectiveState":"disabled_by_profile","concurrency":2},
          {"providerId":"gemini","profileSlot":1,"present":true,"providerEnabled":false,"enabled":false,"effectiveState":"disabled_by_provider","concurrency":2}
        ]}
        """.utf8))
      renderCurrentPage()
      let profileButtons = buttons(content)
      check(containsText(content, "ChatGPT · Profile 2 (Work)"), "profile row displays alias alongside slot")
      check(containsText(content, telaText("Off (provider off)")), "provider-disabled profile shows effective state")
      let cg1Toggle = profileButtons.first { $0.action == #selector(toggleWebProfileEnabled(_:)) && $0.identifier?.rawValue == "chatgpt" && $0.tag == 1 }
      let cg2Toggle = profileButtons.first { $0.action == #selector(toggleWebProfileEnabled(_:)) && $0.identifier?.rawValue == "chatgpt" && $0.tag == 2 }
      let cg2Alias = profileButtons.first { $0.action == #selector(editWebProfileAlias(_:)) && $0.identifier?.rawValue == "chatgpt" && $0.tag == 2 }
      let geminiEnable = profileButtons.first { $0.action == #selector(enableWebProvider(_:)) && $0.identifier?.rawValue == "gemini" }
      let claudeEnable = profileButtons.first { $0.action == #selector(enableWebProvider(_:)) && $0.identifier?.rawValue == "claude" }
      check(cg1Toggle?.title == telaText("Turn off…"), "enabled present profile offers Turn off…")
      check(cg2Toggle?.title == telaText("Turn on"), "disabled profile offers Turn on")
      check(cg2Alias?.title == telaText("Label…"), "present profile offers Label… editing")
      check(geminiEnable?.title == telaText("Turn on") && claudeEnable == nil, "only disabled provider with present profile offers Turn on")
      _ = toggle
    } else {
      check(false, "Work page exposes Advanced disclosure toggle")
    }
    check(!w.isVisible && !NSApp.isActive, "Work onboarding check keeps panel hidden")
    return passed
  }
}

@main struct WorkRefreshFocusProbe {
  @MainActor static func main() async {
    let home = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    guard FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path == home.standardizedFileURL.path else {
      print("Foundation home isolation not established"); exit(2)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let controller = TelaControlCenterController(homeDirectory: home)
    let focus = await controller.verifyRefreshFocus()
    let composition = await TelaControlCenterController(homeDirectory: home).verifyRefreshComposition()
    let unmark = await TelaControlCenterController(homeDirectory: home).verifyRefreshComposition(unmarkOnly: true)
    let remoteComposition = await TelaControlCenterController(homeDirectory: home).verifyRefreshComposition(onRemote: true)
    let remote = TelaControlCenterController(homeDirectory: home).verifyFourTabRemotePresentation()
    let localMcp = TelaControlCenterController(homeDirectory: home).verifyLocalMcpPermissionSetup()
    let workOnboarding = TelaControlCenterController(homeDirectory: home).verifyWorkOnboardingControls()
    exit(focus && composition && unmark && remoteComposition && remote && localMcp && workOnboarding ? 0 : 1)
  }
}
