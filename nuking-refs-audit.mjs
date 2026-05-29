#!/usr/bin/env node
// nuking-refs-audit — silent-drop detector for change-sets.
//
// Given `git diff <base>..<head>` over a repo, enumerate symbols (exports +
// helper functions + class methods + interface fields) that are DELETED in
// the change-set, then grep the rest of the repo (excluding files that are
// themselves part of the change-set) for surviving references to those
// symbols. Each surviving reference is a candidate silent-drop: a ref that
// would break if the change-set landed.
//
// Also catches the "PR-introduced-symbol that another file already calls"
// class: if the head adds a symbol AND another file (also touched by the
// change-set) gains a call to it, that's a new dependency-link the audit
// surfaces alongside.
//
// Usage:
//   node nuking-refs-audit.mjs --repo <path> --base <ref> --head <ref> [--json]
//   node nuking-refs-audit.mjs --repo <path> --diff <unified.diff> [--json]
//
// Output: human-readable substrate enumeration by default; --json for machine.
//
// Design constraints:
// - Zero npm deps. Pure node + git + grep.
// - Regex-based symbol extraction (NOT full TS LSP). False-positive-tolerant
//   by design: cohort surfaces candidates pre-cosign, human reads, decides.
// - Conservative on symbol classes: only matches exported declarations + named
//   class members + interface/type fields. Local consts in function bodies
//   are ignored to keep noise low.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { resolve, relative } from "node:path";

function parseArgs(argv) {
  const args = { repo: process.cwd(), json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") args.repo = resolve(argv[++i]);
    else if (a === "--base") args.base = argv[++i];
    else if (a === "--head") args.head = argv[++i];
    else if (a === "--diff") args.diff = resolve(argv[++i]);
    else if (a === "--json") args.json = true;
    else if (a === "--include-ext") args.includeExt = argv[++i].split(",");
    else if (a === "--help" || a === "-h") {
      console.log(readFileSync(new URL("./README.md", import.meta.url), "utf8"));
      process.exit(0);
    }
  }
  if (!args.diff && (!args.base || !args.head)) {
    console.error("ERROR: need --base and --head, OR --diff <file>");
    process.exit(2);
  }
  args.includeExt = args.includeExt || ["ts", "tsx", "js", "mjs", "cjs", "jsx", "swift", "kt", "py"];
  return args;
}

function git(repo, ...gitArgs) {
  return execFileSync("git", ["-C", repo, ...gitArgs], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function loadDiff(args) {
  if (args.diff) return readFileSync(args.diff, "utf8");
  return git(args.repo, "diff", "--no-color", "--no-ext-diff", "-U0", `${args.base}..${args.head}`);
}

// Parse a unified diff into per-file deleted-lines / added-lines arrays.
function parseUnifiedDiff(diffText) {
  const files = new Map(); // path -> { deleted: [lines], added: [lines], status }
  let cur = null;
  const lines = diffText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      const path = m[2];
      cur = { path, deleted: [], added: [], status: "M" };
      files.set(path, cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("deleted file mode")) cur.status = "D";
    else if (line.startsWith("new file mode")) cur.status = "A";
    else if (line.startsWith("rename from")) cur.status = "R";
    else if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) continue;
    else if (line.startsWith("-") && !line.startsWith("---")) cur.deleted.push(line.slice(1));
    else if (line.startsWith("+") && !line.startsWith("+++")) cur.added.push(line.slice(1));
  }
  return files;
}

// Regex patterns for symbol extraction across multiple languages.
// Returns array of {name, kind}.
const SYMBOL_PATTERNS = [
  // TS/JS exports
  { re: /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g, kind: "export-function" },
  { re: /\bexport\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g, kind: "export-class" },
  { re: /\bexport\s+interface\s+([A-Za-z_$][\w$]*)/g, kind: "export-interface" },
  { re: /\bexport\s+type\s+([A-Za-z_$][\w$]*)/g, kind: "export-type" },
  { re: /\bexport\s+enum\s+([A-Za-z_$][\w$]*)/g, kind: "export-enum" },
  { re: /\bexport\s+const\s+([A-Za-z_$][\w$]*)/g, kind: "export-const" },
  { re: /\bexport\s+let\s+([A-Za-z_$][\w$]*)/g, kind: "export-let" },
  { re: /\bexport\s+\{\s*([^}]+)\s*\}/g, kind: "export-named", multi: true },
  // Local but referenced helpers (function declarations)
  { re: /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g, kind: "function-decl" },
  // Class methods (name followed by ( and optional async modifier)
  { re: /^\s+(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([a-z_$][\w$]*)\s*\([^)]*\)\s*[:{]/gm, kind: "class-method" },
  // Interface/type field names (loose)
  { re: /^\s+([a-z_$][\w$]*)\s*[?]?:\s*[A-Za-z_$\[]/gm, kind: "type-field" },
  // Swift func decls
  { re: /\bfunc\s+([A-Za-z_][\w]*)\s*\(/g, kind: "swift-func" },
  // Swift let/var decls at top of class
  { re: /\b(?:let|var)\s+([A-Za-z_][\w]*)\s*:/g, kind: "swift-prop" },
  // Python def
  { re: /\bdef\s+([A-Za-z_][\w]*)\s*\(/g, kind: "py-def" },
];

const STOPWORDS = new Set([
  "if", "else", "for", "while", "switch", "case", "return", "throw",
  "new", "this", "super", "true", "false", "null", "undefined", "void",
  "typeof", "instanceof", "in", "of", "as", "is", "from", "let", "const",
  "var", "function", "class", "interface", "type", "enum", "export",
  "import", "default", "async", "await", "yield", "try", "catch", "finally",
  "do", "break", "continue", "public", "private", "protected", "static",
  "readonly", "abstract", "override", "self", "cls", "init", "deinit",
  "string", "number", "boolean", "any", "unknown", "never", "object",
]);

function extractSymbols(text) {
  const out = new Map(); // name -> Set<kind>
  for (const { re, kind, multi } of SYMBOL_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1];
      const names = multi ? raw.split(",").map(s => s.trim().split(/\s+as\s+/)[0].trim()) : [raw];
      for (const n of names) {
        if (!n || STOPWORDS.has(n) || n.length < 3) continue;
        if (!out.has(n)) out.set(n, new Set());
        out.get(n).add(kind);
      }
    }
  }
  return out;
}

// Find references to a symbol across the repo, excluding files in the change-set.
function findRefs(repo, symbol, excludePaths, includeExt) {
  const extPattern = includeExt.map(e => `*.${e}`).join(",");
  try {
    // Use git grep for speed + .gitignore awareness. -w word boundary.
    const args = [
      "-C", repo, "grep", "-n", "-w", "--",
      symbol,
      ...includeExt.map(e => `*.${e}`),
    ];
    const out = execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    return out.split("\n")
      .filter(Boolean)
      .map(line => {
        const m = line.match(/^([^:]+):(\d+):(.*)$/);
        if (!m) return null;
        return { file: m[1], line: Number(m[2]), snippet: m[3].trim() };
      })
      .filter(Boolean)
      .filter(r => !excludePaths.has(r.file));
  } catch (e) {
    // git grep exits 1 when no matches; that's fine.
    if (e.status === 1) return [];
    throw e;
  }
}

function audit(args) {
  const diffText = loadDiff(args);
  const files = parseUnifiedDiff(diffText);
  const changedPaths = new Set(files.keys());

  const findings = [];
  const addedSymbolMap = new Map(); // symbol -> {file, kinds}

  for (const [path, info] of files) {
    const deletedText = info.deleted.join("\n");
    const addedText = info.added.join("\n");
    const deletedSyms = extractSymbols(deletedText);
    const addedSyms = extractSymbols(addedText);

    // Symbols truly removed by the change-set: in deleted, NOT in added.
    for (const [name, kinds] of deletedSyms) {
      if (addedSyms.has(name)) continue;
      const refs = findRefs(args.repo, name, changedPaths, args.includeExt);
      if (refs.length === 0) continue;
      findings.push({
        type: "silent-drop-candidate",
        symbol: name,
        kinds: [...kinds],
        removedFrom: path,
        survivingRefs: refs,
      });
    }

    // Symbols newly added (for added-symbol-dependency-link surface)
    for (const [name, kinds] of addedSyms) {
      if (deletedSyms.has(name)) continue;
      addedSymbolMap.set(name, { file: path, kinds: [...kinds] });
    }
  }

  // Bonus class: PR adds a symbol in file A, AND file B (also in change-set)
  // gains a reference to it. Surface as a new-dependency-link.
  for (const [name, meta] of addedSymbolMap) {
    for (const [path, info] of files) {
      if (path === meta.file) continue;
      const addedText = info.added.join("\n");
      const wordRe = new RegExp(`\\b${name}\\b`);
      if (wordRe.test(addedText)) {
        findings.push({
          type: "new-dependency-link",
          symbol: name,
          definedIn: meta.file,
          kinds: meta.kinds,
          newCallerFile: path,
        });
      }
    }
  }

  return { changedFiles: [...changedPaths], findings };
}

function format(result) {
  const { changedFiles, findings } = result;
  const lines = [];
  lines.push(`# nuking-refs-audit report`);
  lines.push(`changed files: ${changedFiles.length}`);
  lines.push(`findings: ${findings.length}`);
  lines.push("");
  const drops = findings.filter(f => f.type === "silent-drop-candidate");
  const links = findings.filter(f => f.type === "new-dependency-link");
  if (drops.length) {
    lines.push(`## SILENT-DROP CANDIDATES (${drops.length})`);
    lines.push(`if you take this change, these refs in surviving files break:`);
    lines.push("");
    for (const d of drops) {
      lines.push(`### symbol \`${d.symbol}\` (${d.kinds.join(",")}) — removed from \`${d.removedFrom}\``);
      for (const r of d.survivingRefs.slice(0, 12)) {
        lines.push(`  - ${r.file}:${r.line}  ${r.snippet.slice(0, 120)}`);
      }
      if (d.survivingRefs.length > 12) lines.push(`  (... +${d.survivingRefs.length - 12} more)`);
      lines.push("");
    }
  }
  if (links.length) {
    lines.push(`## NEW DEPENDENCY-LINKS (${links.length})`);
    lines.push(`PR-introduced symbol called from another file in the same change-set:`);
    lines.push("");
    for (const l of links) {
      lines.push(`- \`${l.symbol}\` (${l.kinds.join(",")}) defined in \`${l.definedIn}\`, newly called from \`${l.newCallerFile}\``);
    }
    lines.push("");
  }
  if (!drops.length && !links.length) {
    lines.push("no silent-drop candidates surfaced. ✓");
  }
  return lines.join("\n");
}

function main() {
  const args = parseArgs(process.argv);
  const result = audit(args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(format(result));
  }
  process.exit(result.findings.length > 0 ? 1 : 0);
}

main();
