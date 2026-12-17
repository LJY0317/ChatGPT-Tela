import { expect, test } from "bun:test";
import { launchdJobField, launchdJobFailureEvidence } from "./launchd-inspection";

test("launchd failure evidence reads only direct bounded fields", () => {
  const output = `job = {\n state = xpcproxy\n pid = 0\n last exit reason = OS_REASON_CODESIGNING\n last exit code = 0x1\n spawn failed = true\n resource coalition = {\n last exit reason = PRIVATE_DETAIL\n pid = 999\n }\n}`;
  expect(launchdJobFailureEvidence(output)).toEqual({ state: "xpcproxy", process: "absent", runs: "unknown", minimumRuntime: "unknown",
    lastExitReason: "OS_REASON_CODESIGNING", lastExitCode: "0x1", spawnFailed: "yes",
    needsLWCRUpdate: "unknown", launchConstraintViolation: false, launchConstraintStage: "none" });
  expect(launchdJobFailureEvidence(`job = {\n state = not running\n resource coalition = {\n last exit reason = OS_REASON_CODESIGNING\n }\n}`))
    .toEqual({ state: "not running", process: "unknown", runs: "unknown", minimumRuntime: "unknown", lastExitReason: "unknown", lastExitCode: "unknown", spawnFailed: "unknown",
      needsLWCRUpdate: "unknown", launchConstraintViolation: false, launchConstraintStage: "none" });
});

test("launchd inspection recognizes the confirmed stale-LWCR launch constraint failure", () => {
  const output = `gui/501/io.tela.chat = {\n state = spawn failed\n pid = 0\n last exit reason = OS_REASON_CODESIGNING\n last exit code = 78: EX_CONFIG\n properties = partial import | resolve program | needs LWCR update | has LWCR\n}`;
  expect(launchdJobFailureEvidence(output)).toEqual({ state: "spawn failed", process: "absent", runs: "unknown", minimumRuntime: "unknown",
    lastExitReason: "OS_REASON_CODESIGNING", lastExitCode: "78: EX_CONFIG", spawnFailed: "yes",
    needsLWCRUpdate: "yes", launchConstraintViolation: true, launchConstraintStage: "stage2" });
  expect(launchdJobFailureEvidence(output.replace("needs LWCR update | ", "" )).launchConstraintViolation).toBe(false);

  // Real macOS launchctl print shape observed on bundled-agent upgrades:
  // state stays "not running", "job state = spawn failed" is separate, and "last exit code" is omitted.
  const realMacOutput = `gui/501/io.tela.chat = {\n managed_by = com.apple.xpc.ServiceManagement\n state = not running\n minimum runtime = 10\n runs = 1\n last exit reason = OS_REASON_CODESIGNING\n job state = spawn failed\n properties = partial import | resolve program | needs LWCR update | has LWCR\n}`;
  expect(launchdJobFailureEvidence(realMacOutput)).toEqual({ state: "not running", process: "unknown", runs: "1", minimumRuntime: "10",
    lastExitReason: "OS_REASON_CODESIGNING", lastExitCode: "unknown", spawnFailed: "yes",
    needsLWCRUpdate: "yes", launchConstraintViolation: true, launchConstraintStage: "stage1" });
  expect(launchdJobFailureEvidence(realMacOutput.replace("needs LWCR update | ", "")).launchConstraintViolation).toBe(false);
  expect(launchdJobFailureEvidence(realMacOutput.replace("needs LWCR update | ", "")).launchConstraintStage).toBe("none");
});

test("launchd recognizes repeated EX_CONFIG + needs LWCR without any exit reason or failed job state", () => {
  const output = `gui/501/io.tela.gateway = {\n state = not running\n runs = 6\n last exit code = 78: EX_CONFIG\n properties = partial import | needs LWCR update | has LWCR\n}`;
  const evidence = launchdJobFailureEvidence(output);
  expect(evidence).toMatchObject({ state: "not running", runs: "6", lastExitReason: "unknown",
    lastExitCode: "78: EX_CONFIG", spawnFailed: "unknown", needsLWCRUpdate: "yes", launchConstraintViolation: true, launchConstraintStage: "stage2" });
  expect(launchdJobFailureEvidence(output.replace("78: EX_CONFIG", "78")).launchConstraintStage).toBe("stage2");
  expect(launchdJobFailureEvidence(output.replace("needs LWCR update | ", "")).launchConstraintViolation).toBe(false);
  expect(launchdJobFailureEvidence(output.replace("78: EX_CONFIG", "77: EX_NOPERM")).launchConstraintViolation).toBe(false);
});

test("launchd xpcproxy process with needs LWCR is transitional, not running", () => {
  const evidence = launchdJobFailureEvidence(`job = {\n state = xpcproxy\n pid = 432\n runs = 0\n properties = needs LWCR update | has LWCR\n}`);
  expect(evidence).toMatchObject({ state: "xpcproxy", process: "present", launchConstraintViolation: false, launchConstraintStage: "none" });
  expect(evidence.state).not.toBe("running");
});

test("launchd running PID takes precedence over historical spawn failure fields", () => {
  const output = `job = {\n state = running\n pid = 321\n job state = spawn failed\n last exit reason = OS_REASON_CODESIGNING\n last exit code = 78: EX_CONFIG\n properties = partial import | needs LWCR update | has LWCR\n}`;
  const evidence = launchdJobFailureEvidence(output);
  expect(evidence.state).toBe("running");
  expect(evidence.process).toBe("present");
  expect(evidence.spawnFailed).toBe("no");
  expect(evidence.launchConstraintViolation).toBe(false);
  expect(evidence.launchConstraintStage).toBe("none");
});


test("launchd inspection recognizes spawn scheduled state", () => {
  const output = `gui/501/io.tela.chat = {\n state = spawn scheduled\n runs = 1\n minimum runtime = 10\n}`;
  const evidence = launchdJobFailureEvidence(output);
  expect(evidence.state).toBe("spawn scheduled");
  expect(evidence.runs).toBe("1");
  expect(evidence.minimumRuntime).toBe("10");
});

test("launchd inspection ignores nested requirement dictionaries using arrow syntax", () => {
  const output = `gui/501/example = {
    path = /tmp/example.plist
    state = running
    LWCR = {
      "reqs" => {
        "cdhash" => {
          "$in" => [
            0 = hash
          ]
        }
      }
      "vers" => 1
    }
    resource coalition = {
      state = active
    }
  }`;
  expect(launchdJobField(output, "state")).toBe("running");
  expect(launchdJobField(output, "path")).toBe("/tmp/example.plist");
});

test("launchd inspection still rejects duplicate, unbalanced, and nested-only authority", () => {
  for (const output of [
    "job = {\nstate = running\nstate = waiting\n}",
    "job = {\nstate = running\nreqs => {\n}",
    "job = {\nreqs => {\nstate = running\n}\n}",
    "job = {\nstate = running\n}\nother = {\nstate = waiting\n}",
  ]) expect(() => launchdJobField(output, "state")).toThrow();
});
