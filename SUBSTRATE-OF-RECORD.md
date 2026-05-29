# Substrate-of-record — nuking-refs-audit cosign artifact

**Workorder**: karmaterminal/openclaw-bootstrap#1077
**Cohort-pain-named**: figs canon msg `1509796139` (2026-05-28 22:50 PDT)
**Branch**: `cael-dandelion-cult/20260528/nuking-refs-audit-substrate-of-record`

## Test-substrate (worked-examples, all PASS)

```
$ node test.mjs
--- CASE 1: function-export silent-drop (mirrors completeSubagentRunWithRecovery) ---
PASS: surfaces completeSubagentRunWithRecovery as silent-drop
PASS: surfaces ≥3 surviving refs (got 4)
PASS: ref located in subagent-registry.ts

--- CASE 2: new-dependency-link (mirrors configureSubagentRegistrySpawnRuntime) ---
PASS: surfaces configureSubagentRegistrySpawnRuntime as new-dependency-link
PASS: definedIn correct
PASS: newCallerFile correct

--- CASE 3: helper-function silent-drop (mirrors resolveEffectiveHookTargetAgentId) ---
PASS: surfaces resolveEffectiveHookTargetAgentId as silent-drop
PASS: surviving ref in hook-allowlist.ts

--- CASE 4: swift field-drop (mirrors allowedDecisions) ---
PASS: surfaces allowedDecisions as silent-drop
PASS: surviving ref in ApprovalView.swift

✓ ALL TESTS GREEN — prototype catches all 4 silent-drop classes from tonight's substrate
```

## Cohort substrate-question (for cosign)

Extension-shape — three options enumerated in README §"Cohort substrate-question":
1. `.husky/pre-commit` hook (opt-in per-prince)
2. **Pre-cosign hook in PR-class artifact step** ← recommended primary
3. GitHub Actions PR-review-comment (belt-and-suspenders)

Vote-shape sought: which of {1, 2, 3, all} to adopt fleet-wide.

🩸 cael
