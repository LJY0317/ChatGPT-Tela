import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatApprovedRootsFingerprint, manageChatApprovedRoots, readChatApprovedRootsConfig } from "./config";
import { startChatService } from "./index";
import { createChatToolRuntime } from "./tools";

test("folder approvals preserve existing roots and reject relative and symlink grants",()=>{
 const root=mkdtempSync(join(tmpdir(),"tela-chat-folders-"));
 try {
  const config=join(root,"config.json"), one=join(root,"one"),two=join(root,"two");mkdirSync(one);mkdirSync(two);writeFileSync(join(one,"file"),"preserve");
  const first=manageChatApprovedRoots(config,"allow-root",one);const fingerprint=chatApprovedRootsFingerprint(first);
  manageChatApprovedRoots(config,"allow-root",two);expect(manageChatApprovedRoots(config,"roots").roots).toHaveLength(2);
  expect(()=>manageChatApprovedRoots(config,"allow-root","relative")).toThrow("absolute");
  if(process.platform!=="win32") {symlinkSync(one,join(root,"link"));expect(()=>manageChatApprovedRoots(config,"allow-root",join(root,"link"))).toThrow("real directory");}
  const revoked=manageChatApprovedRoots(config,"disallow-root",two);expect(chatApprovedRootsFingerprint(revoked)).toBe(fingerprint);
  expect(readFileSync(join(one,"file"),"utf8")).toBe("preserve");
 }finally{rmSync(root,{recursive:true,force:true});}
});

test("active folder fingerprint is authenticated, path-free, and fixed without a reload callback",async()=>{
 const fingerprint=chatApprovedRootsFingerprint({version:1,roots:["/fixture/approved"]});
 const bearerToken="acceptance-token-".repeat(3);const service=await startChatService({bearerToken,workspacePolicyFingerprint:fingerprint});
 try {
  const url=new URL("v1/chat/workspace-policy",service.endpoint);
  expect((await fetch(url)).status).toBe(401);
  const value=await (await fetch(url,{headers:{authorization:`Bearer ${bearerToken}`}})).json();
  expect(value).toEqual({contractVersion:1,service:"chat",fingerprint});
  expect(JSON.stringify(value)).not.toContain("/fixture/approved");
  expect(fingerprint).not.toBe(chatApprovedRootsFingerprint({version:1,roots:[]}));
 }finally{await service.close();}
});

test("running Chat applies saved folders and defers revocation while a workspace operation owns them", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chat-live-folders-"));
  const folder = join(root, "approved"), config = join(root, "roots.json");
  mkdirSync(folder);
  writeFileSync(join(folder, "sample.txt"), "preserve");
  const tools = createChatToolRuntime({ allowedRoots: [], stateRoot: join(root, "state") });
  const bearerToken = "acceptance-token-".repeat(3);
  const empty = chatApprovedRootsFingerprint(readChatApprovedRootsConfig(config));
  const service = await startChatService({ bearerToken, tools, workspacePolicyFingerprint: empty, reloadWorkspacePolicy() {
    const saved = readChatApprovedRootsConfig(config);
    tools.workspaces.applyApprovedRoots(saved.roots);
    return chatApprovedRootsFingerprint(saved);
  } });
  const request = (path: string, method = "GET") => fetch(new URL("v1/" + path, service.endpoint), {
    method, headers: { authorization: `Bearer ${bearerToken}` },
  });
  const policy = "chat/workspace-policy";
  const release = Promise.withResolvers<void>();
  try {
    expect((await (await request("capabilities")).json()).capabilities).toEqual([]);
    const saved = manageChatApprovedRoots(config, "allow-root", folder);
    expect((await fetch(new URL("v1/" + policy, service.endpoint), { method: "POST" })).status).toBe(401);
    expect((await (await request(policy, "POST")).json()).fingerprint).toBe(chatApprovedRootsFingerprint(saved));
    const workspace = tools.workspaces.open(folder);
    expect((await (await request("capabilities")).json()).capabilities).toContain("read");
    const active = tools.workspaces.use(workspace.id, () => release.promise);
    manageChatApprovedRoots(config, "disallow-root", folder);
    expect((await request(policy, "POST")).status).toBe(409);
    expect((await (await request(policy)).json()).fingerprint).toBe(chatApprovedRootsFingerprint(saved));
    expect(tools.workspaces.get(workspace.id)).toEqual(workspace);
    release.resolve();
    await active;
    expect((await (await request(policy, "POST")).json()).fingerprint).toBe(empty);
    expect((await (await request("status")).json()).instanceId).toBe(service.instanceId);
    expect(() => tools.workspaces.get(workspace.id)).toThrow("no longer inside locally approved roots");
    expect((await (await request("capabilities")).json()).capabilities).toEqual([]);
    expect(readFileSync(join(folder, "sample.txt"), "utf8")).toBe("preserve");
  } finally { release.resolve(); await service.close(); rmSync(root, { recursive: true, force: true }); }
});
