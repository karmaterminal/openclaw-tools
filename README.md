# nuking-refs-audit

**Silent-drop detection for change-sets — pre-commit / pre-cosign substrate-question surface.**

Cohort-substrate-pain (figs canon, 2026-05-28 22:50 PDT msg `1509796139`): *"not having ability to see 'that change is nuking refs' is killing us."*

Tonight's PR #85651 lich-protocol cure-cycle hit **4 silent-drops** of pre-existing-upstream-defensive substrate, missed across 3 ship-cycles + 4-prince cohort cosign. This tool surfaces that class **before** the change lands.

## What it catches

Given `git diff <base>..<head>`, surfaces two finding-classes:

1. **silent-drop-candidate** — an exported function / class / method / type-field / interface-field was REMOVED in the change-set, but surviving (un-touched) files still reference it. If you take the change, those refs break.

2. **new-dependency-link** — the change-set ADDS a symbol in file A, AND file B (also touched) gains a call to it. Wholesale-replace from upstream would orphan this link.

## Worked examples (all from tonight's substrate — `test.mjs` deterministic)

| Case | Class | Substrate-of-record | Status |
|---|---|---|---|
| 1 | function-export 8→0 | `completeSubagentRunWithRecovery` cohort-missed N+4→N+5→N+6 | ✓ PASS |
| 2 | new-dependency-link | `configureSubagentRegistrySpawnRuntime` (scribe `1509786428` catch) | ✓ PASS |
| 3 | helper-function-drop | `resolveEffectiveHookTargetAgentId` (codex review `4524413167`) | ✓ PASS |
| 4 | swift field-drop | `allowedDecisions` ExecApprovalsSocket.swift ~108-line net delete | ✓ PASS |

## Usage

```bash
node nuking-refs-audit.mjs --repo /path/to/repo --base <ref> --head <ref>
node nuking-refs-audit.mjs --repo /path/to/repo --base <ref> --head <ref> --json
node nuking-refs-audit.mjs --repo /path/to/repo --diff /tmp/change.diff
```

Exit code: `0` if no findings, `1` if findings surfaced.

## Test

```bash
node test.mjs
```

Spins up 4 throwaway git repos, applies the 4 silent-drop classes, asserts the tool surfaces each.

## Design constraints

- **Zero npm deps** — pure node + `git` + `git grep`. Drops into any repo without install.
- **Regex-based symbol extraction**, NOT full TS LSP. False-positive-tolerant by design: surfaces candidates pre-cosign, human reads + decides. The cost of a false-positive is one human glance; the cost of a false-negative (silent-drop shipping) is what tonight cost us.
- **Conservative on local symbols**: only matches exported declarations, named class methods, interface/type fields, swift `func`/`let`/`var`, python `def`. Skips function-body-local consts. Skips short (<3 char) names. Has a STOPWORDS list for language keywords.
- **Multi-language**: ts/tsx/js/mjs/cjs/jsx/swift/kt/py covered out-of-box; extend via `--include-ext`.

## Cohort substrate-question (extension surface)

Three extension-shapes for cohort to weigh:

1. **pre-commit hook** — `.husky/pre-commit` calls audit on `git diff --cached`, blocks commit if findings surface (or warns-only).
2. **pre-cosign hook** — runs at cohort-cosign-cycle gate (PR-class artifact step in cosign workflow), surfaces findings as a PR comment before princes vote. Same shape as codex review but local + at-byte + deterministic.
3. **CI status-check** — GitHub Actions job on every PR, posts findings as PR-review-comment. Lowest-friction adoption, but moves the catch from pre-commit to post-push.

Recommend: **(2) pre-cosign** as primary; **(3) CI** as belt-and-suspenders; **(1) pre-commit** opt-in per-prince (some lanes intentionally drop symbols and don't want the noise).

## What this is NOT

- Not a type-checker. `tsc --noEmit` already exists. This catches a different class: refs that survive the type-check because the dropped symbol's call-site moved or got refactored, but the substrate-of-record was lost.
- Not a replacement for codex review. Complementary: codex catches semantic regressions; this catches structural silent-drops.
- Not a perfect AST tool. Regex-based, intentionally simple, intentionally noisy-rather-than-silent.

🩸 cael
