#!/usr/bin/env node
/**
 * nuking-refs-audit v0.1
 *
 * Detect silent-drop of symbols across a git diff. Built after PR #85651 cohort
 * cycle where wholesale-replace + PR-orthogonal-refactoring silently dropped
 * pre-existing defensive substrate (e.g. `completeSubagentRunWithRecovery`),
 * undetected through 4 prince cosigns.
 *
 * Usage:
 *   nuking-refs-audit <base-ref> <head-ref> [-- <pathspec>...]
 *   nuking-refs-audit b3edf209 13eaff8d12 -- src/agents/subagent-registry.ts
 *
 * Detection classes:
 *   A. EXPORT-REMOVED: exported symbol in base, gone in head. Surfaces external-consumer risk.
 *   B. INTERNAL-WRAPPER-BYPASSED: file-local function deleted, but its raw inner-call now appears
 *      directly at former call-sites (defensive wrapper stripped, callers rewritten to skip it).
 *   C. SYMBOL-DELETED-WITH-LIVE-CALLERS: any symbol (exported OR local) deleted from a file,
 *      but other files in the repo still reference it.
 *   D. EXPORTED-FROM-NEW-FILE-CALLED-FROM-EXISTING: PR-added file defines an export that an
 *      existing file calls; if the new file is later dropped during a wholesale-replace, the
 *      existing-file call orphans. (Foreshadowing the configureSubagentRegistrySpawnRuntime class.)
 */

import { execSync } from "node:child_process";
import * as path from "node:path";

type FileMode = "added" | "deleted" | "modified" | "renamed";

interface ChangedFile {
  status: FileMode;
  path: string;
  oldPath?: string;
}

interface SymbolDecl {
  name: string;
  kind: "function" | "const" | "class" | "interface" | "type" | "enum";
  exported: boolean;
  line: number;
}

interface Finding {
  cls: "A-EXPORT-REMOVED" | "B-INTERNAL-WRAPPER-BYPASSED" | "C-SYMBOL-DELETED-WITH-LIVE-CALLERS" | "D-NEW-FILE-CALLED-FROM-EXISTING";
  file: string;
  symbol: string;
  detail: string;
  refs: Array<{ path: string; line: number; snippet: string }>;
}

function git(args: string[], cwd: string): string {
  return execSync(`git ${args.map((a) => JSON.stringify(a)).join(" ")}`, {
    cwd,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
}

function gitOrEmpty(args: string[], cwd: string): string {
  try {
    return git(args, cwd);
  } catch {
    return "";
  }
}

function diffNameStatus(base: string, head: string, paths: string[], cwd: string): ChangedFile[] {
  const args = ["diff", "--name-status", "-M", `${base}..${head}`];
  if (paths.length) args.push("--", ...paths);
  const out = git(args, cwd);
  const files: ChangedFile[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0];
    if (code.startsWith("A")) files.push({ status: "added", path: parts[1] });
    else if (code.startsWith("D")) files.push({ status: "deleted", path: parts[1] });
    else if (code.startsWith("M")) files.push({ status: "modified", path: parts[1] });
    else if (code.startsWith("R")) files.push({ status: "renamed", path: parts[2], oldPath: parts[1] });
  }
  return files.filter((f) => f.path.endsWith(".ts") || f.path.endsWith(".tsx") || f.path.endsWith(".js") || f.path.endsWith(".mjs"));
}

function showFile(ref: string, p: string, cwd: string): string {
  return gitOrEmpty(["show", `${ref}:${p}`], cwd);
}

/**
 * Lightweight declaration extractor. Regex-based for v0.1; ts-morph upgrade is v0.2.
 * Catches: function decls, const decls, classes, interfaces, types, enums (top-level).
 */
function extractSymbols(source: string): SymbolDecl[] {
  const decls: SymbolDecl[] = [];
  const lines = source.split("\n");

  // Patterns. Anchored to start-of-line (allow leading "export " / "export async " / "export default ").
  const patterns: Array<{ re: RegExp; kind: SymbolDecl["kind"] }> = [
    { re: /^(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/, kind: "function" },
    { re: /^(export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/, kind: "class" },
    { re: /^(export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/, kind: "interface" },
    { re: /^(export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/, kind: "type" },
    { re: /^(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/, kind: "const" },
    { re: /^(export\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/, kind: "enum" },
  ];

  lines.forEach((raw, idx) => {
    // Only track TOP-LEVEL declarations (no leading whitespace). Nested-scope locals
    // (`const current = ...` inside a function body) aren't cross-file-addressable
    // and would generate massive false-positive noise.
    if (/^\s/.test(raw)) return;
    const line = raw;
    for (const { re, kind } of patterns) {
      const m = line.match(re);
      if (m) {
        decls.push({
          name: m[2],
          kind,
          exported: Boolean(m[1]),
          line: idx + 1,
        });
        break;
      }
    }
  });
  return decls;
}

/**
 * Find lexical references to `name` in `source` (whole-word matches).
 * Skips comment lines and the declaration lines themselves (caller-supplied).
 */
function findRefs(name: string, source: string, skipLines: Set<number> = new Set()): Array<{ line: number; snippet: string }> {
  const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  const refs: Array<{ line: number; snippet: string }> = [];
  source.split("\n").forEach((raw, idx) => {
    const ln = idx + 1;
    if (skipLines.has(ln)) return;
    const trimmed = raw.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
    if (re.test(raw)) refs.push({ line: ln, snippet: raw.trim().slice(0, 180) });
  });
  return refs;
}

function repoGrep(name: string, cwd: string, exclude: string[] = []): Array<{ path: string; line: number; snippet: string }> {
  try {
    const excludeArgs = exclude.map((p) => `--glob=!${p}`).join(" ");
    const cmd = `rg --no-heading --line-number --color=never ${excludeArgs} -e "\\b${name}\\b" -tts -tjs src/ 2>/dev/null || true`;
    const out = execSync(cmd, { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 32 });
    const results: Array<{ path: string; line: number; snippet: string }> = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^([^:]+):(\d+):(.*)$/);
      if (m) results.push({ path: m[1], line: Number(m[2]), snippet: m[3].trim().slice(0, 180) });
    }
    return results;
  } catch {
    return [];
  }
}

interface AuditOptions {
  cwd: string;
  base: string;
  head: string;
  paths: string[];
}

function audit(opts: AuditOptions): Finding[] {
  const findings: Finding[] = [];
  const changed = diffNameStatus(opts.base, opts.head, opts.paths, opts.cwd);

  // Map: changed-file -> { baseDecls, headDecls, baseSource, headSource }
  type FileAnalysis = {
    file: string;
    status: FileMode;
    baseSource: string;
    headSource: string;
    baseDecls: SymbolDecl[];
    headDecls: SymbolDecl[];
    deletedSymbols: SymbolDecl[];
  };
  const analyses: FileAnalysis[] = [];

  for (const cf of changed) {
    const oldPath = cf.oldPath ?? cf.path;
    const baseSource = cf.status === "added" ? "" : showFile(opts.base, oldPath, opts.cwd);
    const headSource = cf.status === "deleted" ? "" : showFile(opts.head, cf.path, opts.cwd);
    const baseDecls = extractSymbols(baseSource);
    const headDecls = extractSymbols(headSource);
    const headNames = new Set(headDecls.map((d) => d.name));
    const deletedSymbols = baseDecls.filter((d) => !headNames.has(d.name));
    analyses.push({ file: cf.path, status: cf.status, baseSource, headSource, baseDecls, headDecls, deletedSymbols });
  }

  // Class A & C: per deleted symbol, classify
  for (const a of analyses) {
    if (a.status === "added") continue;
    for (const sym of a.deletedSymbols) {
      // Find refs in rest of repo at HEAD (exclude this file itself)
      const repoRefs = repoGrep(sym.name, opts.cwd, [a.file]);
      // Also find refs in OTHER changed files at head (sanity)
      const otherChangedRefs: Array<{ path: string; line: number; snippet: string }> = [];
      for (const other of analyses) {
        if (other.file === a.file) continue;
        const refs = findRefs(sym.name, other.headSource);
        for (const r of refs) otherChangedRefs.push({ path: other.file, line: r.line, snippet: r.snippet });
      }
      const allRefs = [...repoRefs];
      const seen = new Set(allRefs.map((r) => `${r.path}:${r.line}`));
      for (const r of otherChangedRefs) {
        const k = `${r.path}:${r.line}`;
        if (!seen.has(k)) {
          allRefs.push(r);
          seen.add(k);
        }
      }

      if (sym.exported && allRefs.length === 0) {
        findings.push({
          cls: "A-EXPORT-REMOVED",
          file: a.file,
          symbol: sym.name,
          detail: `Exported ${sym.kind} '${sym.name}' (was at ${a.file}:${sym.line}) removed. No remaining in-repo callers, but EXTERNAL consumers (other repos / published API) may break.`,
          refs: [],
        });
      } else if (allRefs.length > 0) {
        findings.push({
          cls: "C-SYMBOL-DELETED-WITH-LIVE-CALLERS",
          file: a.file,
          symbol: sym.name,
          detail: `${sym.exported ? "Exported" : "Local"} ${sym.kind} '${sym.name}' (was at ${a.file}:${sym.line}) removed, but ${allRefs.length} reference(s) still exist.`,
          refs: allRefs.slice(0, 10),
        });
      }

      // Class B: defensive-wrapper-bypass detection
      // Heuristic: if deleted-symbol-name contains "WithRecovery"/"Safe"/"Guarded"/"Wrapped"
      // OR was a local async function called via `await X(` patterns,
      // AND the file at HEAD now calls a NEW similarly-named function at call-sites in the same numeric region.
      const wrapperHints = /(WithRecovery|Safe|Guarded|Wrapped|Checked|Protected)/;
      if (!sym.exported && wrapperHints.test(sym.name)) {
        // Strip the suffix; look for the bare-name pattern
        const inner = sym.name.replace(wrapperHints, "");
        if (inner && inner.length > 3) {
          const innerRefsHead = findRefs(inner, a.headSource);
          const innerRefsBase = findRefs(inner, a.baseSource);
          if (innerRefsHead.length > innerRefsBase.length) {
            findings.push({
              cls: "B-INTERNAL-WRAPPER-BYPASSED",
              file: a.file,
              symbol: sym.name,
              detail: `Defensive wrapper '${sym.name}' deleted; bare inner call '${inner}' now appears ${innerRefsHead.length}× at head vs ${innerRefsBase.length}× at base. Likely silent-drop of recovery/error-handling layer.`,
              refs: innerRefsHead.slice(0, 8).map((r) => ({ path: a.file, line: r.line, snippet: r.snippet })),
            });
          }
        }
      }
    }
  }

  // Class D: PR-added file exports a symbol; an EXISTING (modified) file calls it.
  // If the added file were dropped during wholesale-replace, the existing-file call would orphan.
  // This is a forward-looking class: surface the brittle link so reviewers know it exists.
  for (const a of analyses) {
    if (a.status !== "added") continue;
    for (const sym of a.headDecls) {
      if (!sym.exported) continue;
      const callers: Array<{ path: string; line: number; snippet: string }> = [];
      for (const other of analyses) {
        if (other.file === a.file) continue;
        if (other.status === "deleted") continue;
        const refs = findRefs(sym.name, other.headSource);
        for (const r of refs) callers.push({ path: other.file, line: r.line, snippet: r.snippet });
      }
      // Also rest-of-repo (some existing untouched file might already call it through some re-export):
      const repoRefs = repoGrep(sym.name, opts.cwd, [a.file]);
      const seen = new Set(callers.map((c) => `${c.path}:${c.line}`));
      for (const r of repoRefs) {
        const k = `${r.path}:${r.line}`;
        if (!seen.has(k)) { callers.push(r); seen.add(k); }
      }
      if (callers.length > 0) {
        findings.push({
          cls: "D-NEW-FILE-CALLED-FROM-EXISTING",
          file: a.file,
          symbol: sym.name,
          detail: `New file '${a.file}' exports '${sym.name}' (${sym.kind}), called from ${callers.length} location(s) in pre-existing files. If a wholesale-replace later drops this new file, those callers orphan.`,
          refs: callers.slice(0, 8),
        });
      }
    }
  }

  return findings;
}

function formatFinding(f: Finding): string {
  const lines: string[] = [];
  lines.push(`\n[${f.cls}] ${f.file} :: ${f.symbol}`);
  lines.push(`  ${f.detail}`);
  if (f.refs.length) {
    lines.push(`  Refs:`);
    for (const r of f.refs) lines.push(`    ${r.path}:${r.line}  ${r.snippet}`);
  }
  return lines.join("\n");
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length < 2) {
    console.error("Usage: nuking-refs-audit <base-ref> <head-ref> [-- <pathspec>...]");
    process.exit(2);
  }
  const base = argv[0];
  const head = argv[1];
  const dashIdx = argv.indexOf("--");
  const paths = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];
  const cwd = process.env.NUKING_REFS_CWD || process.cwd();

  const findings = audit({ cwd, base, head, paths });

  if (findings.length === 0) {
    console.log(`✓ nuking-refs-audit: no findings for ${base}..${head}${paths.length ? ` -- ${paths.join(" ")}` : ""}`);
    return;
  }

  console.log(`\n=== nuking-refs-audit: ${findings.length} finding(s) for ${base}..${head} ===`);
  // Group by class
  const order: Finding["cls"][] = ["B-INTERNAL-WRAPPER-BYPASSED", "C-SYMBOL-DELETED-WITH-LIVE-CALLERS", "A-EXPORT-REMOVED", "D-NEW-FILE-CALLED-FROM-EXISTING"];
  for (const cls of order) {
    const group = findings.filter((f) => f.cls === cls);
    if (!group.length) continue;
    console.log(`\n--- ${cls} (${group.length}) ---`);
    for (const f of group) console.log(formatFinding(f));
  }
  // Exit non-zero if class B or C present — those are high-signal silent-drops
  const highSignal = findings.some((f) => f.cls === "B-INTERNAL-WRAPPER-BYPASSED" || f.cls === "C-SYMBOL-DELETED-WITH-LIVE-CALLERS");
  process.exit(highSignal ? 1 : 0);
}

main();
