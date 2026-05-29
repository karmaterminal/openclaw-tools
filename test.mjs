#!/usr/bin/env node
// Test harness: deterministic worked-examples that mirror tonight's 4 silent-drops.
// Builds tiny git repo fixtures, applies a diff, runs nuking-refs-audit,
// asserts the symbol is surfaced.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AUDIT = new URL("./nuking-refs-audit.mjs", import.meta.url).pathname;

function sh(cwd, ...args) {
  return execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
}

function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `nra-${label}-`));
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "config", "user.email", "test@cael");
  sh(dir, "git", "config", "user.name", "test");
  return dir;
}

function commit(dir, msg, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(dir, path.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(full, content);
  }
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "commit", "-q", "-m", msg);
}

function runAudit(dir, base, head) {
  try {
    const out = execFileSync("node", [AUDIT, "--repo", dir, "--base", base, "--head", head, "--json"], { encoding: "utf8" });
    return JSON.parse(out);
  } catch (e) {
    // exit 1 = findings present; that's fine, parse stdout
    if (e.stdout) return JSON.parse(e.stdout);
    throw e;
  }
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`PASS: ${msg}`);
  return true;
}

// ============================================================
// CASE 1: completeSubagentRunWithRecovery 8→0 silent-drop class
// (function defined + exported in registry-completion.ts, called 8x from
//  subagent-registry.ts; wholesale-replace drops the definition.)
// ============================================================
function case1() {
  console.log("\n--- CASE 1: function-export silent-drop (mirrors completeSubagentRunWithRecovery) ---");
  const dir = makeRepo("case1");
  commit(dir, "base", {
    "src/registry-completion.ts": `
export async function completeSubagentRunWithRecovery(id: string) {
  // recovery logic
  return { ok: true, id };
}

export function otherHelper(x: number) { return x + 1; }
`.trim(),
    "src/subagent-registry.ts": `
import { completeSubagentRunWithRecovery, otherHelper } from "./registry-completion";

export async function finalize(id: string) {
  const a = await completeSubagentRunWithRecovery(id);
  const b = await completeSubagentRunWithRecovery(id + "-retry");
  const c = await completeSubagentRunWithRecovery(id + "-2");
  return [a, b, c];
}

export function tick() { return otherHelper(1); }
`.trim(),
  });
  const base = sh(dir, "git", "rev-parse", "HEAD").trim();
  commit(dir, "wholesale-replace: drop recovery", {
    "src/registry-completion.ts": `
// upstream wholesale replacement — recovery removed
export function otherHelper(x: number) { return x + 1; }
`.trim(),
  });
  const head = sh(dir, "git", "rev-parse", "HEAD").trim();
  const r = runAudit(dir, base, head);
  const drop = r.findings.find(f => f.symbol === "completeSubagentRunWithRecovery" && f.type === "silent-drop-candidate");
  assert(drop, "surfaces completeSubagentRunWithRecovery as silent-drop");
  if (drop) {
    assert(drop.survivingRefs.length >= 3, `surfaces ≥3 surviving refs (got ${drop.survivingRefs.length})`);
    assert(drop.survivingRefs.some(r => r.file === "src/subagent-registry.ts"), "ref located in subagent-registry.ts");
  }
  rmSync(dir, { recursive: true, force: true });
}

// ============================================================
// CASE 2: PR-introduced symbol called from another touched file
// (configureSubagentRegistrySpawnRuntime class — new file defines, existing
//  file calls; wholesale-take-upstream resolution would orphan.)
// ============================================================
function case2() {
  console.log("\n--- CASE 2: new-dependency-link (mirrors configureSubagentRegistrySpawnRuntime) ---");
  const dir = makeRepo("case2");
  commit(dir, "base", {
    "src/subagent-registry.ts": `
export function bootRegistry() {
  // baseline
}
`.trim(),
  });
  const base = sh(dir, "git", "rev-parse", "HEAD").trim();
  commit(dir, "feat: spawn-runtime", {
    "src/subagent-registry-spawn-runtime.ts": `
export function configureSubagentRegistrySpawnRuntime(opts: { mode: string }) {
  return { configured: true, ...opts };
}
`.trim(),
    "src/subagent-registry.ts": `
import { configureSubagentRegistrySpawnRuntime } from "./subagent-registry-spawn-runtime";

export function bootRegistry() {
  configureSubagentRegistrySpawnRuntime({ mode: "default" });
}
`.trim(),
  });
  const head = sh(dir, "git", "rev-parse", "HEAD").trim();
  const r = runAudit(dir, base, head);
  const link = r.findings.find(f => f.symbol === "configureSubagentRegistrySpawnRuntime" && f.type === "new-dependency-link");
  assert(link, "surfaces configureSubagentRegistrySpawnRuntime as new-dependency-link");
  if (link) {
    assert(link.definedIn === "src/subagent-registry-spawn-runtime.ts", "definedIn correct");
    assert(link.newCallerFile === "src/subagent-registry.ts", "newCallerFile correct");
  }
  rmSync(dir, { recursive: true, force: true });
}

// ============================================================
// CASE 3: helper-function dropped (mirrors resolveEffectiveHookTargetAgentId)
// ============================================================
function case3() {
  console.log("\n--- CASE 3: helper-function silent-drop (mirrors resolveEffectiveHookTargetAgentId) ---");
  const dir = makeRepo("case3");
  commit(dir, "base", {
    "src/hooks.ts": `
export function resolveEffectiveHookTargetAgentId(req: any): string {
  return req?.targetAgentId ?? "default";
}

export function runHook(req: any) {
  const target = resolveEffectiveHookTargetAgentId(req);
  console.log(target);
}
`.trim(),
    "src/hook-allowlist.ts": `
import { resolveEffectiveHookTargetAgentId } from "./hooks";

export function checkAllowlist(req: any, allow: string[]) {
  const tgt = resolveEffectiveHookTargetAgentId(req);
  return allow.includes(tgt);
}
`.trim(),
  });
  const base = sh(dir, "git", "rev-parse", "HEAD").trim();
  commit(dir, "drop allowlist helper", {
    "src/hooks.ts": `
export function runHook(req: any) {
  const target = req?.targetAgentId ?? "default";
  console.log(target);
}
`.trim(),
  });
  const head = sh(dir, "git", "rev-parse", "HEAD").trim();
  const r = runAudit(dir, base, head);
  const drop = r.findings.find(f => f.symbol === "resolveEffectiveHookTargetAgentId");
  assert(drop, "surfaces resolveEffectiveHookTargetAgentId as silent-drop");
  if (drop) assert(drop.survivingRefs.some(r => r.file === "src/hook-allowlist.ts"), "surviving ref in hook-allowlist.ts");
  rmSync(dir, { recursive: true, force: true });
}

// ============================================================
// CASE 4: Swift type-field dropped (mirrors allowedDecisions in ExecApprovalsSocket.swift)
// ============================================================
function case4() {
  console.log("\n--- CASE 4: swift field-drop (mirrors allowedDecisions) ---");
  const dir = makeRepo("case4");
  commit(dir, "base", {
    "apps/macos/ExecApprovalsSocket.swift": `
struct ApprovalRequest {
    let id: String
    let allowedDecisions: [String]
    let prompt: String
}

func handleApproval(req: ApprovalRequest) {
    print(req.allowedDecisions)
}
`.trim(),
    "apps/macos/ApprovalView.swift": `
func renderDecisionButtons(req: ApprovalRequest) {
    for d in req.allowedDecisions {
        print("button: \\(d)")
    }
}
`.trim(),
  });
  const base = sh(dir, "git", "rev-parse", "HEAD").trim();
  commit(dir, "drop allowedDecisions", {
    "apps/macos/ExecApprovalsSocket.swift": `
struct ApprovalRequest {
    let id: String
    let prompt: String
}

func handleApproval(req: ApprovalRequest) {
    print(req.id)
}
`.trim(),
  });
  const head = sh(dir, "git", "rev-parse", "HEAD").trim();
  const r = runAudit(dir, base, head);
  const drop = r.findings.find(f => f.symbol === "allowedDecisions");
  assert(drop, "surfaces allowedDecisions as silent-drop");
  if (drop) assert(drop.survivingRefs.some(r => r.file === "apps/macos/ApprovalView.swift"), "surviving ref in ApprovalView.swift");
  rmSync(dir, { recursive: true, force: true });
}

case1();
case2();
case3();
case4();

if (process.exitCode) {
  console.log("\n💀 SOME TESTS FAILED");
} else {
  console.log("\n✓ ALL TESTS GREEN — prototype catches all 4 silent-drop classes from tonight's substrate");
}
