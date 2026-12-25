import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runBugCli } from "./bug-command";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tela-bug-cli-"));
  const paths = {
    logsRoot: join(root, "logs"),
    installManifest: join(root, "ownership-v1.json"),
  };
  return { root, paths };
}

test("bug CLI reads Korean UTF-8 + BOM + CRLF --body-file and supports show/list/resolve", async () => {
  const { root, paths } = fixture();
  try {
    const bodyFile = join(root, "report.md");
    writeFileSync(bodyFile, "\uFEFF## 시도한 작업\r\n한글 본문 테스트\r\n## 결과 JSON\r\n{\"ok\":false}\r\n", "utf8");

    const run = async (args: readonly string[]) => {
      let out = "";
      await runBugCli(args, {
        paths,
        edition: "full",
        productVersion: "2.0.0",
        platform: "win32",
        arch: "x64",
        osRelease: "10.0.22631",
        writeStdout: text => { out += text; },
      });
      return out;
    };

    const help = await run(["--help"]);
    expect(help).toContain("--body-file");
    expect(help).toContain("What I tried");

    const created = JSON.parse(await run([
      "report",
      "--title", "웹 위임 응답 누락",
      "--body-file", bodyFile,
      "--ref", "incident_00000000-0000-4000-8000-000000000001",
      "--ref", "incident_00000000-0000-4000-8000-000000000002",
    ]));
    expect(created.ref).toMatch(/^bug_/);
    expect(created.linkedDiagnosticRefs).toHaveLength(2);

    const shown = JSON.parse(await run(["show", "--ref", created.ref]));
    expect(shown.body).toBe("## 시도한 작업\n한글 본문 테스트\n## 결과 JSON\n{\"ok\":false}\n");
    expect(shown.environment).toEqual({
      productVersion: "2.0.0",
      edition: "full",
      platform: "win32",
      arch: "x64",
      osRelease: "10.0.22631",
    });

    const listed = JSON.parse(await run(["list"]));
    expect(listed.reports.map((r: { ref: string }) => r.ref)).toEqual([created.ref]);

    await run(["note", "--ref", created.ref, "--body", "원인 확인"]);
    const noted = JSON.parse(await run(["show", "--ref", created.ref]));
    expect(noted).toMatchObject({ status: "open", createdAt: created.createdAt });
    expect(noted.body).toMatch(/\n## Added 2.*Z\n원인 확인\n$/);

    const resolved = JSON.parse(await run(["resolve", "--ref", created.ref, "--note", "수정 완료"]));
    expect(resolved.status).toBe("resolved");
    expect(resolved.note).toBe("수정 완료");

    await expect(run(["report", "--title", "dup", "--body", "a", "--body-file", bodyFile]))
      .rejects.toThrow("mutually exclusive");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
