import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyPackagedInstallFromPayload, planPackagedInstallFromPayload } from "./packaged-install";
import { applyPackagedRepairFromPayload, planPackagedRepairFromPayload } from "./packaged-repair";
import { readOwnershipManifest, writeOwnershipManifest } from "./ownership";
import { ServiceRegistrationInstaller, ServiceRegistrationManager, serviceRegistrationResourceForDefinition } from "./service-registration";
import { installPackagedMenuBarRegistration, refreshPackagedMenuBar, packagedMenuBarReadyPath, waitForPackagedMenuBar } from "./packaged-menu-bar";
import type { ServiceRegistrationCommandRunner } from "./service-registration";
import { MAC_LAUNCHER, MAC_PARENT_BUNDLE_ID, MAC_REGISTRATION_HELPER, macAgentPath, renderMacBundleAgent } from "./mac-background-registration";
import { PackagedServiceTransitionError } from "./packaged-service-controller";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tela-menu-refresh-")), home = join(root, "home"); mkdirSync(home);
  const paths = new Map<string, string>();
  let readyBlueprint: Awaited<ReturnType<typeof planPackagedInstallFromPayload>>["blueprint"];
  const calls: string[] = [], events: string[] = [];
  const runner: ServiceRegistrationCommandRunner = { async run(command, args) {
    if (command !== "/bin/launchctl") throw Error("unexpected platform command");
    calls.push(args.join(" "));
    const id = args.at(-1)!.split("/").at(-1)!;
    if (args[0] === "bootstrap") {
      paths.set(id.replace(/\.plist$/, ""), args.at(-1)!);
      if (id.includes("menu-bar") && readyBlueprint) {
        events.push("refresh-ui");
        mkdirSync(readyBlueprint.paths.runtimeRoot,{recursive:true});
        const ownership=readOwnershipManifest(readyBlueprint.paths.installManifest)!;
        // A directly relaunched GUI has no launcher parent PID.
        writeFileSync(packagedMenuBarReadyPath(readyBlueprint.paths),JSON.stringify({pid:process.pid,parentPid:1,productVersion:ownership.productVersion}));
      }
      return {exitCode:0,stdout:"",stderr:""};
    }
    if (args[0] === "print") return {exitCode:paths.has(id)?0:1,
      stdout:paths.has(id)?`job = {\n path = ${paths.get(id)}\n state = running\n}\n`:"",stderr:""};
    if (args[0] === "bootout") { paths.delete(id); return {exitCode:0,stdout:"",stderr:""}; }
    if (args[0] === "kickstart") return {exitCode:0,stdout:"",stderr:""};
    throw Error("unexpected launchd action");
  }};
  function payload(version: string) {
    const p=join(root, version);mkdirSync(p);writeFileSync(join(p,"tela"),version,{mode:0o755});
    writeFileSync(join(p,"menu"),version,{mode:0o755});
    writeFileSync(join(p,"tela-package-v1.json"),JSON.stringify({version:1,product:"tela",productVersion:version,
      launcher:{executable:"tela"},profileRuntime:{executable:"tela",entrypoint:"tela"},
      menuBar:{executable:"menu"},
      lifecycle:{transitionLaunch:1,sourceCancellation:1},services:Object.fromEntries(["gateway","chat"].map(service=>[service,{executable:"tela",arguments:["service",service]}]))}));return p;
  }
  const source=payload("1.0.0"),options={platform:"darwin" as const,home,environment:{},runner};
  const planned=await planPackagedInstallFromPayload({payloadSourcePath:source,...options});
  await applyPackagedInstallFromPayload({planned,payloadSourcePath:source,...options});
  readyBlueprint=planned.blueprint;

  const states=new Map(["gateway","chat"].map(s=>[s,true]));
  const services={async inspect(s:string){return states.get(s)?"running" as const:"stopped" as const;},
    async quiesce(s:string){events.push("stop-"+s);states.set(s,false);},async resume(s:string){events.push("start-"+s);states.set(s,true);}};
  return {root,source,options,blueprint:planned.blueprint,services,calls,events};
}

test("menu startup observes a valid receipt even when fs.watch omits the filename", async()=>{
 const moduleUrl=new URL('./packaged-menu-bar.ts',import.meta.url).href;
 const source=`
  import {mock} from 'bun:test';
  import * as fs from 'node:fs';
  import {join} from 'node:path';
  import {tmpdir} from 'node:os';
  import {EventEmitter} from 'node:events';
  let notify;
  mock.module('node:fs',()=>({...fs,watch:(_path,listener)=>{
   notify=listener;const observer=new EventEmitter();observer.close=()=>{};return observer;
  }}));
  const {waitForPackagedMenuBar,packagedMenuBarReadyPath}=await import(${JSON.stringify(moduleUrl)});
  const runtimeRoot=fs.mkdtempSync(join(tmpdir(),'tela-menu-watch-'));
  try {
   const paths={runtimeRoot},abort=new AbortController();
   const pending=waitForPackagedMenuBar({paths,productVersion:'2.0.0',signal:abort.signal});
   fs.writeFileSync(packagedMenuBarReadyPath(paths),JSON.stringify({pid:process.pid,parentPid:4321,productVersion:'2.0.0'}));
   notify('rename',null);
   abort.abort();
   await pending;
  } finally {fs.rmSync(runtimeRoot,{recursive:true,force:true});}
 `;
 const child=Bun.spawn([process.execPath,'--eval',source],{stdout:'pipe',stderr:'pipe'});
 const error=await new Response(child.stderr).text();
 expect({code:await child.exited,error}).toEqual({code:0,error:''});
});

const macTest=process.platform === "darwin" ? test : test.skip;
macTest("healthy repair also refreshes UI; changed registration never receives restart authority",async()=>{
 const f=await fixture();try{
  const plan=await planPackagedRepairFromPayload({payloadSourcePath:f.source,...f.options});
  await applyPackagedRepairFromPayload({plan,payloadSourcePath:f.source,services:f.services,...f.options});
  expect(f.events).toEqual(["refresh-ui"]);
  expect(f.calls.some(call=>call.startsWith("kickstart -"))).toBe(false);
  expect(f.calls.some(call=>call.startsWith("bootout"))).toBe(true);
  const manifest=readOwnershipManifest(plan.blueprint.paths.installManifest)!;
  const before=f.calls.length;
  await expect(refreshPackagedMenuBar({blueprint:plan.blueprint,manifest:{...manifest,resources:manifest.resources.filter(r=>r.id!==plan.blueprint.menuBar!.resource.id)},runner:f.options.runner})).rejects.toThrow("ownership");
  expect(f.calls).toHaveLength(before);
  writeFileSync(join(plan.blueprint.paths.binaryRoot,"menu"),"damaged-ui");
  const damaged=await planPackagedRepairFromPayload({payloadSourcePath:f.source,...f.options});
  expect(damaged.payload.action).toBe("repair");
  await applyPackagedRepairFromPayload({plan:damaged,payloadSourcePath:f.source,services:f.services,...f.options});
  expect(readFileSync(join(plan.blueprint.paths.binaryRoot,"menu"),"utf8")).toBe("1.0.0");
  expect(f.events.slice(-5)).toEqual(["stop-gateway","stop-chat","start-chat","start-gateway","refresh-ui"]);
 }finally{rmSync(f.root,{recursive:true,force:true});}
});

macTest("GUI acknowledgement accepts Sparkle parentage but rejects an old version",async()=>{
 const f=await fixture();try{
  const paths=f.blueprint.paths;mkdirSync(paths.runtimeRoot,{recursive:true});
  writeFileSync(packagedMenuBarReadyPath(paths),JSON.stringify({pid:process.pid,parentPid:1234,productVersion:"1.0.0"}));
  const abort=new AbortController();
  const pending=waitForPackagedMenuBar({paths,productVersion:"2.0.0",signal:abort.signal});
  abort.abort();await expect(pending).rejects.toThrow("did not acknowledge startup");
  const ready=waitForPackagedMenuBar({paths,productVersion:"2.0.0",signal:new AbortController().signal});
  await new Promise<void>(resolve=>setImmediate(()=>{
   // Match the Swift UI's Data.write(options: .atomic): publish a new
   // directory entry instead of relying on in-place file-write notifications.
   const receipt=packagedMenuBarReadyPath(paths);
   writeFileSync(receipt+".tmp",JSON.stringify({pid:process.pid,parentPid:4321,productVersion:"2.0.0"}));
   renameSync(receipt+".tmp",receipt);
   resolve();
  }));
  await ready;
 }finally{rmSync(f.root,{recursive:true,force:true});}
});

macTest("renewal replaces an owned old executable registration and preserves foreign edits", async()=>{
 const f=await fixture();try{
  const menu=f.blueprint.menuBar!,path=f.blueprint.paths.installManifest;
  let manifest=readOwnershipManifest(path)!;
  await new ServiceRegistrationManager({platform:'darwin',runner:f.options.runner}).release(menu.resource,manifest);
  const definition={platform:'darwin' as const,content:menu.definition.platform==='darwin'?menu.definition.content.replace('/usr/bin/open','/old/owned/launcher'):''};
  const resource=serviceRegistrationResourceForDefinition({resourceId:menu.resource.id,owner:'product',registrationId:menu.resource.registrationId,markerPath:menu.resource.identity!.markerPath,definitionPath:menu.resource.identity!.definitionPath!,definition});
  manifest={...manifest,resources:manifest.resources.map(r=>r.id===resource.id?resource:r)};writeOwnershipManifest(path,manifest);
  await new ServiceRegistrationInstaller({platform:'darwin',runner:f.options.runner}).install({manifestPath:path,manifest,resource,definition});
  await refreshPackagedMenuBar({blueprint:f.blueprint,manifest,runner:f.options.runner});
  expect(readFileSync(menu.resource.identity!.definitionPath!,'utf8')).toContain('/usr/bin/open');
  expect(readOwnershipManifest(path)!.resources.find(r=>r.id===resource.id)).toEqual(menu.resource);
  writeFileSync(menu.resource.identity!.definitionPath!,'foreign edited definition');const before=f.calls.length;
  await expect(installPackagedMenuBarRegistration({blueprint:f.blueprint,manifest:readOwnershipManifest(path)!,runner:f.options.runner})).rejects.toThrow('ownership');
  expect(f.calls.slice(before).some(x=>x.startsWith('bootout'))).toBe(false);
  expect(readFileSync(menu.resource.identity!.definitionPath!,'utf8')).toBe('foreign edited definition');
 }finally{rmSync(f.root,{recursive:true,force:true});}
});

function bundledMenuAppSource(root: string, version = "1.0.0") {
  const source = join(root, "Tela.app");
  mkdirSync(join(source, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(source, "Contents/Resources"), { recursive: true });
  mkdirSync(join(source, "Contents/Frameworks/Electron.app/Contents/MacOS"), { recursive: true });
  mkdirSync(join(source, "Contents/Library/LaunchAgents"), { recursive: true });
  writeFileSync(join(source, "Contents/Info.plist"), "<plist/>");
  writeFileSync(join(source, MAC_LAUNCHER), version, { mode: 0o755 });
  writeFileSync(join(source, MAC_REGISTRATION_HELPER), version, { mode: 0o755 });
  writeFileSync(join(source, "Contents/Frameworks/Electron.app/Contents/MacOS/Electron"), version, { mode: 0o755 });
  writeFileSync(join(source, "Contents/Resources/runtime.js"), version);
  for (const kind of ["chat", "gateway", "menu-bar"] as const) {
    const label = "io.tela." + kind;
    writeFileSync(
      macAgentPath(source, label),
      renderMacBundleAgent(label, MAC_LAUNCHER, kind === "menu-bar" ? ["--tela-open-at-login"] : ["service", kind], kind === "menu-bar"),
    );
  }
  writeFileSync(join(source, "Contents/Resources/tela-package-v1.json"), JSON.stringify({
    version: 1,
    product: "tela",
    productVersion: version,
    macBundledAgents: 1,
    launcher: { executable: MAC_LAUNCHER },
    menuBar: { executable: MAC_REGISTRATION_HELPER },
    profileRuntime: { executable: "Contents/Frameworks/Electron.app/Contents/MacOS/Electron", entrypoint: "Contents/Resources/runtime.js" },
    lifecycle: { transitionLaunch: 1, sourceCancellation: 1 },
    services: Object.fromEntries(["gateway", "chat"].map(service => [service, { executable: MAC_LAUNCHER, arguments: ["service", service] }])),
  }));
  return source;
}

macTest("bundled menu-bar registration recovers stage 1 OS_REASON_CODESIGNING -> EX_CONFIG (78) -> owned refresh", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-menu-lwcr-")), home = join(root, "home");
  mkdirSync(home);
  try {
    const source = bundledMenuAppSource(root, "1.0.0");
    const helperActions: string[] = [];
    const launchctlCalls: string[] = [];
    const loaded = new Set<string>();
    let menuStaleLwcr = false;
    let menuStage2 = false;
    let menuRuns = 0;
    let menuUnloadPending = false;
    const runner: ServiceRegistrationCommandRunner = {
      async run(command, args) {
        if (command.endsWith("/" + MAC_REGISTRATION_HELPER) && args[0] === "--tela-background-registration") {
          const action = args[1]!;
          const label = args[2]!.replace(/\.plist$/, "");
          if (label === "io.tela.menu-bar") helperActions.push(action);
          if (action === "status") return { exitCode: 0, stdout: loaded.has(label) ? "enabled" : "notRegistered", stderr: "" };
          if (action === "refresh-unregister" || action === "unload") {
            loaded.delete(label);
            if (label === "io.tela.menu-bar") menuUnloadPending = true;
            return { exitCode: 0, stdout: "notRegistered", stderr: "" };
          }
          if (action === "register") {
            loaded.add(label);
            if (label === "io.tela.menu-bar") {
              if (menuUnloadPending) throw Error("menu-bar registered before launchd unloaded old job");
              // Real macOS behavior: RunAtLoad spawns immediately on register;
              // only refreshing from stage 2 clears stale LWCR.
              if (menuStaleLwcr && menuStage2) {
                menuStaleLwcr = false;
                menuRuns = 1;
              } else if (menuStaleLwcr) {
                menuRuns = 1;
              }
            }
            return { exitCode: 0, stdout: "enabled", stderr: "" };
          }
        }
        if (command === "/bin/launchctl") {
          launchctlCalls.push(args.join(" "));
          const label = args.at(-1)!.split("/").at(-1)!;
          if (args[0] === "print") {
            if (label === "io.tela.menu-bar" && menuUnloadPending) {
              menuUnloadPending = false;
              return { exitCode: 113, stdout: "", stderr: "not loaded" };
            }
            if (!loaded.has(label)) return { exitCode: 113, stdout: "", stderr: "not loaded" };
            if (label === "io.tela.menu-bar" && menuStaleLwcr) {
              const exitCode = menuStage2 ? "\n last exit code = 78: EX_CONFIG" : "";
              return {
                exitCode: 0,
                stdout: `gui/501/io.tela.menu-bar = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = not running\n job state = spawn failed\n runs = ${menuRuns}\n last exit reason = OS_REASON_CODESIGNING${exitCode}\n properties = partial import | resolve program | needs LWCR update | has LWCR\n}\n`,
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: `gui/501/${label} = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = not running\n runs = ${label === "io.tela.menu-bar" ? menuRuns : 0}\n last exit code = 0\n properties = partial import | resolve program | has LWCR\n}\n`,
              stderr: "",
            };
          }
          if (args[0] === "kickstart" && label === "io.tela.menu-bar") {
            menuRuns += 1;
            if (menuStaleLwcr) menuStage2 = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
        }
        throw Error(`unexpected command: ${command} ${args.join(" ")}`);
      },
    };
    const options = { platform: "darwin" as const, home, environment: {}, runner };
    const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
    await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });

    // Simulate 1503 update finish: menu-bar was unloaded in prepare, then re-registered and hit
    // stage 1 OS_REASON_CODESIGNING | needs LWCR update on its immediate RunAtLoad spawn.
    loaded.delete("io.tela.menu-bar");
    menuStaleLwcr = true;
    menuStage2 = false;
    menuRuns = 0;
    helperActions.length = 0;
    launchctlCalls.length = 0;

    const manifest = readOwnershipManifest(planned.blueprint.paths.installManifest)!;
    await installPackagedMenuBarRegistration({ blueprint: planned.blueprint, manifest, runner, userId: 501, transitionTimeoutMs: 500 });

    expect(helperActions).toEqual(["register", "status", "refresh-unregister", "register"]);
    expect(launchctlCalls.filter(call => call.startsWith("kickstart "))).toEqual(["kickstart gui/501/io.tela.menu-bar"]);
    expect(menuStaleLwcr).toBe(false);
    expect(menuStage2).toBe(true);
    expect(menuRuns).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macTest("bundled menu-bar preserves requiresApproval, fails fast on non-LWCR spawn failure, and allows unloading spawn-failed job", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-menu-lwcr-guards-")), home = join(root, "home");
  mkdirSync(home);
  try {
    const source = bundledMenuAppSource(root, "1.0.0");
    const helperActions: string[] = [];
    let menuStatus: "enabled" | "requiresApproval" | "notRegistered" = "notRegistered";
    let menuLoaded = false;
    let menuOutput = "";
    const runner: ServiceRegistrationCommandRunner = {
      async run(command, args) {
        if (command.endsWith("/" + MAC_REGISTRATION_HELPER) && args[0] === "--tela-background-registration") {
          const action = args[1]!;
          const label = args[2]!.replace(/\.plist$/, "");
          if (label === "io.tela.menu-bar") helperActions.push(action);
          if (action === "status") return { exitCode: 0, stdout: label === "io.tela.menu-bar" ? menuStatus : "notRegistered", stderr: "" };
          if (action === "register") {
            if (label === "io.tela.menu-bar") { menuStatus = "enabled"; menuLoaded = true; }
            return { exitCode: 0, stdout: "enabled", stderr: "" };
          }
          if (action === "unload" || action === "refresh-unregister") {
            if (label === "io.tela.menu-bar") {
              if (menuStatus === "requiresApproval") return { exitCode: 0, stdout: "requiresApproval", stderr: "" };
              menuStatus = "notRegistered";
              menuLoaded = false;
            }
            return { exitCode: 0, stdout: "notRegistered", stderr: "" };
          }
        }
        if (command === "/bin/launchctl" && args[0] === "print") {
          const label = args.at(-1)!.split("/").at(-1)!;
          if (label === "io.tela.menu-bar") {
            if (!menuLoaded) return { exitCode: 113, stdout: "", stderr: "not loaded" };
            return { exitCode: 0, stdout: menuOutput, stderr: "" };
          }
          return { exitCode: 0, stdout: `gui/501/${label} = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = not running\n properties = has LWCR\n}\n`, stderr: "" };
        }
        throw Error(`unexpected command: ${command} ${args.join(" ")}`);
      },
    };
    menuOutput = `gui/501/io.tela.menu-bar = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = not running\n properties = has LWCR\n}\n`;
    const options = { platform: "darwin" as const, home, environment: {}, runner };
    const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
    await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });
    const manifest = readOwnershipManifest(planned.blueprint.paths.installManifest)!;

    // 1. Stage 2 LWCR with requiresApproval must preserve user approval decision.
    menuStatus = "requiresApproval";
    menuOutput = `gui/501/io.tela.menu-bar = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = not running\n job state = spawn failed\n last exit reason = OS_REASON_CODESIGNING\n last exit code = 78: EX_CONFIG\n properties = partial import | resolve program | needs LWCR update | has LWCR\n}\n`;
    helperActions.length = 0;
    await expect(installPackagedMenuBarRegistration({ blueprint: planned.blueprint, manifest, runner, userId: 501, transitionTimeoutMs: 500 }))
      .rejects.toThrow("System Settings > Login Items & Extensions");
    expect(helperActions).toEqual(["status"]);

    // 2. Non-LWCR spawn failure must fail fast with bounded launchd evidence rather than succeeding silently.
    menuStatus = "enabled";
    menuOutput = `gui/501/io.tela.menu-bar = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = spawn failed\n last exit reason = OS_REASON_CODESIGNING\n properties = partial import | resolve program | has LWCR\n}\n`;
    helperActions.length = 0;
    const error = await installPackagedMenuBarRegistration({ blueprint: planned.blueprint, manifest, runner, userId: 501, transitionTimeoutMs: 500 }).catch(err => err);
    expect(error).toBeInstanceOf(PackagedServiceTransitionError);
    expect((error as Error).message).toContain("launchd spawn failed for menu-bar");
    expect(helperActions).toEqual([]);

    // 3. Preparing a subsequent update must allow unloading a job stuck in "state = spawn failed".
    const installer = new ServiceRegistrationInstaller({ platform: "darwin", runner });
    await installer.unloadForPayloadReplacement({
      manifestPath: planned.blueprint.paths.installManifest,
      manifest,
      resource: planned.blueprint.menuBar!.resource,
      definition: planned.blueprint.menuBar!.definition,
    });
    expect(helperActions).toEqual(["unload"]);
    expect(menuLoaded).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
