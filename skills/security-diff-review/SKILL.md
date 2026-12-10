---
name: security-diff-review
description: Read-only security-focused differential review, fail-open insecure-defaults audit, and codebase-wide variant analysis with mandatory false-positive refutation (`file:line` grounded). Use before landing sensitive changes (`resume --land`) or merging PRs.
---

# Security Diff & Insecure-Defaults Review

Perform a strict, **read-only** security audit of a git diff, squashed relay commit (`startBaselineSha..finalCommitSha`), or PR. Inspired by Trail of Bits' `differential-review`, `insecure-defaults`, `variant-analysis`, and `fp-check` workflow.

## Workflow

1. **Scope the Differential Context**
   - Inspect `git diff <base>..<head>` and recent git history (`git log -n 10 --oneline`) for touched files to understand security-relevant assumptions and prior fixes.
   - If `semgrep` or `codeql` is installed and applicable, run targeted read-only scans; otherwise rely on direct code inspection and mark tool scans `NOT_RUN`.
2. **Audit Across 3 Security Axes**
   - **Axis 1 — Differential Vulnerability Introduction:** AuthN/AuthZ bypasses, injection (SQL/shell/command/path traversal/XSS/SSRF), trust-boundary crossings, deserialization, race/TOCTOU windows, and secret/PII leakage into logs or artifacts.
   - **Axis 2 — Insecure Defaults (Fail-Open):** Missing validation, permissive CORS/CSP/permissions, fallback to unauthenticated/bypass mode on error, disabled TLS/checksum verification, or silent catch blocks that treat errors as success.
   - **Axis 3 — Variant Analysis:** For any confirmed bug or risky pattern found in the diff, search the rest of the repository (`git grep` / `rg`) for sibling occurrences of the same pattern.
3. **Mandatory False-Positive Refutation Gate (`fp-check`)**
   - Before reporting any finding, actively try to **disprove** it by tracing callers, framework protections, types, and runtime guards.
   - Drop theoretical or unreachable issues. Keep only findings with a concrete exploit/failure path backed by exact `file:line` evidence.

## Output Format

1. **Security Verdict:** `Clean` / `Needs Fixes (P2)` / `Blocked (P1 Security Finding)`
2. **Verified Findings Table:** Severity (`P1`/`P2`), Axis (`Diff` | `Insecure-Default` | `Variant`), `file:line`, Concrete Exploit/Failure Path, Refutation Check Passed, Minimal Fix Direction.
3. **Variant Search & Scanner Status:** Sibling files checked and whether static scanners (`semgrep`/`codeql`) were run or `NOT_RUN`.
