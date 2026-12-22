import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, setDefaultTimeout } from "bun:test";
// Windows process spawns (git, PowerShell, ConPTY) run several times slower than on macOS.
// Bun applies a preload default only to the first file; package.json passes --timeout for full runs.
setDefaultTimeout(60_000);
// Test runners must never inherit the active product's diagnostic sink or private capture policy.
const root=mkdtempSync(join(tmpdir(),"tela-test-diagnostics-"));
process.env.TELA_DIAGNOSTIC_FILE=join(root,"test.diagnostics.jsonl");
process.env.TELA_DIAGNOSTIC_ENVIRONMENT="test";
// Tests must never read or remove the signed-in profiles and held requests of the installed product.
process.env.TELA_PROFILE_ROOT=join(root,"profiles");
// Parallel workers load this once per test file and end without an exit event.
afterAll(()=>rmSync(root,{recursive:true,force:true}));
process.on("exit",()=>{delete process.env.TELA_DIAGNOSTIC_FILE;rmSync(root,{recursive:true,force:true});});
