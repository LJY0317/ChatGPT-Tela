import { test, expect } from "bun:test";
import { PRODUCT_IDENTIFIERS, PRODUCT_BRAND } from "@tela/core";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

test("macOS Tela translations come from the shipped .lproj bundle and respect the saved language", () => {
  if (process.platform !== "darwin") return;
  const root = mkdtempSync(join(tmpdir(), "tela-ui-language-"));
  try {
    const executable = join(root, "language-proof");
    const harness = join(root, "main.swift");
    cpSync(resolve("apps/menu-bar-macos/TelaLocalizations.bundle"), join(root, "TelaLocalizations.bundle"), { recursive: true });
    writeFileSync(harness, [
      "import Foundation",
      "@main struct Proof {",
      "  static func main() throws {",
      "    let prefs = URL(fileURLWithPath: CommandLine.arguments[1])",
      "    telaReloadUILanguage(at: prefs)",
      "    precondition(telaStoredUILanguage(at: prefs) == .english)",
      "    precondition(ProductIdentity.readEnv(ProductIdentity.productEditionEnv, [\"TELA_PRODUCT_EDITION\": \"\", \"CHATGPT_TELA_PRODUCT_EDITION\": \"old\"]) == \"\")",
      "    precondition(ProductIdentity.readEnv(ProductIdentity.productEditionEnv, [\"CHATGPT_TELA_PRODUCT_EDITION\": \"old\"]) == nil)",
      "    precondition(telaText(\"Home\") == \"Home\")",
      ...Object.entries(PRODUCT_BRAND).map(([key, value]) =>
        `    precondition(ProductBrand.${key} == ${JSON.stringify(value)})`),
      ...(["cli", "dataDirectory", "appBundle", "bundleIdPrefix", "macLaunchAgentPrefix", "macMenuBarBundleId", "macChatControlCenterBundleId", "macMenuBarExecutable", "macMaintenanceExecutable", "macMaintenanceBundleId", "envPrefix"] as const).map(key =>
        `    precondition(ProductIdentity.${key} == ${JSON.stringify(PRODUCT_IDENTIFIERS[key])})`),
      ...Object.entries({
        applicationSupportPath: `Library/Application Support/${PRODUCT_IDENTIFIERS.dataDirectory}`,
        logsPath: `Library/Logs/${PRODUCT_IDENTIFIERS.dataDirectory}`,
        installedAppPath: `Applications/${PRODUCT_IDENTIFIERS.appBundle}`,
        menuBarLock: `${PRODUCT_IDENTIFIERS.macMenuBarExecutable}.lock`,
        menuBarReadyFile: `${PRODUCT_IDENTIFIERS.dataDirectory}/runtime/menu-bar-ready.json`,
        preferencesPath: `Library/Application Support/${PRODUCT_IDENTIFIERS.dataDirectory}/config/preferences-v1.json`,
        productEditionEnv: "TELA_PRODUCT_EDITION",
        productVersionEnv: "TELA_PRODUCT_VERSION",
        packagedLauncherExecutableEnv: "TELA_PACKAGED_LAUNCHER_EXECUTABLE",
        menuBarReadyFileEnv: "TELA_MENU_BAR_READY_FILE",
        maintenanceOperationEnv: "TELA_MAINTENANCE_OPERATION",
        maintenancePayloadEnv: "TELA_MAINTENANCE_PAYLOAD",
        maintenanceWorkspaceEnv: "TELA_MAINTENANCE_WORKSPACE",
      }).map(([key, value]) => `    precondition(ProductIdentity.${key} == ${JSON.stringify(value)})`),
      "    precondition(String(format: telaText(\"%@, update available\"), ProductBrand.name) == \"Tela, update available\")",
      "    try telaSetUILanguage(.korean, at: prefs)",
      "    precondition(telaStoredUILanguage(at: prefs) == .korean)",
      "    precondition(telaText(\"Home\") == \"홈\")",
      "    precondition(String(format: telaText(\"%@, update available\"), ProductBrand.name) == \"Tela, 업데이트 가능\")",
      "    precondition(String(format: telaText(\"Remove %@?\"), ProductBrand.name) == \"Tela를 제거할까요?\")",
      "    precondition(String(format: telaText(\"Repair %@?\"), ProductBrand.name) == \"Tela를 복구할까요?\")",
      "    precondition(String(format: telaText(\"%@ Maintenance\"), ProductBrand.name) == \"Tela 관리\")",
      "    precondition(telaText(\"Language\") == \"언어\")",
      "    precondition(telaText(\"Permissions for copied config\") == \"복사할 설정의 권한\")",
      "    precondition(telaText(\"Full\") == \"전체\")",
      "    precondition(telaText(\"Files\") == \"파일\")",
      "    precondition(telaText(\"Read-only\") == \"읽기 전용\")",
      "    precondition(telaText(\"Read, edit, and run commands.\") == \"읽기·편집·명령 실행 허용\")",
      "    precondition(telaText(\"Read and edit files; no commands.\") == \"파일 읽기·편집 허용, 명령 실행 불가\")",
      "    precondition(telaText(\"Read only; no edits or commands.\") == \"읽기만 허용, 편집·명령 실행 불가\")",
      "    precondition(telaText(\"Local MCP\") == \"로컬 MCP\")",
      "    precondition(telaText(\"Remote access\") == \"원격 접속\")",
      "    precondition(telaText(\"Off not confirmed\") == \"꺼짐 확인 안 됨\")",
      "    precondition(telaText(\"Planned\") == \"예정\")",
      "    precondition(telaText(\"Quit Tela Menu\") == \"Tela 메뉴 종료\")",
      "    precondition(telaText(\"Resume Recovery\") == \"복구 이어서 완료\")",
      "    precondition(telaText(\"Inspect…\") == \"살펴보기…\")",
      "    precondition(telaText(\"In use\") == \"사용 중\")",
      "    precondition(telaText(\"No active delegation\") == \"진행 중인 위임 없음\")",
      "    precondition(telaText(\"Tool approvals\") == \"도구 승인\")",
      "    precondition(telaText(\"Auto-approve tool requests\") == \"도구 요청 자동 승인\")",
      "    precondition(telaText(\"Connect…\") == \"연결…\")",
      "    precondition(telaText(\"Sign in again…\") == \"다시 로그인…\")",
      "    precondition(telaText(\"Turn off…\") == \"끄기…\")",
      "    precondition(telaText(\"Connected\") == \"연결됨\")",
      "    precondition(telaText(\"Not connected\") == \"연결 안 됨\")",
      "    precondition(telaText(\"Delegate to another AI\") == \"다른 AI에 맡기기\")",
      "    precondition(telaText(\"AI connections\") == \"AI 연결\")",
      "    precondition(telaText(\"File and command tools\") == \"파일·명령 도구 연결\")",
      "    precondition(telaText(\"Tasks at the same time\") == \"동시에 실행할 작업 수\")",
      "    precondition(telaText(\"Enabled\") == \"켜짐\")",
      "    precondition(telaText(\"Off (provider off)\") == \"꺼짐 (제공자 꺼짐)\")",
      "    precondition(telaText(\"Label…\") == \"라벨…\")",
      "    precondition(telaText(\"Profile label\") == \"프로필 라벨\")",
      "    precondition(telaText(\"Save\") == \"저장\")",
      "    precondition(String(format: telaText(\"Ask %@ to review this plan and point out anything missing.\"), \"Gemini\") == \"이 계획을 Gemini에 맡겨 빠진 부분을 검토해 줘.\")",
      "    precondition(telaText(\"Login not verified\") == \"로그인 확인 안 됨\")",
      "    precondition(telaText(\"Saved setup: login verified\") == \"저장된 설정: 로그인 확인됨\")",
      "    precondition(telaText(\"Connect Tailscale to restore the external connector.\") == \"외부 커넥터를 사용하려면 Tailscale을 연결하세요.\")",
      "    precondition(telaText(\"Untranslated app text\") == \"Untranslated app text\")",
      "    try telaWritePreference(\"mcpDeviceName\", value: \"My Mac\", at: prefs)",
      "    precondition(telaStoredUILanguage(at: prefs) == .korean)",
      "    try telaSetUILanguage(.english, at: prefs)",
      "    precondition(telaText(\"Home\") == \"Home\")",
      "    try telaSetUILanguage(.system, at: prefs)",
      "    precondition(telaStoredUILanguage(at: prefs) == .system)",
      "  }",
      "}",
    ].join("\n"));
    const compile = spawnSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library",
      resolve("apps/menu-bar-macos/localization.swift"), harness, "-o", executable], { encoding: "utf8" });
    expect(compile.status, compile.stderr).toBe(0);
    const run = spawnSync(executable, [join(root, "preferences.json")], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
