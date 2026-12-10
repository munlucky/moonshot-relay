# Default Git Commit Message Policy (All Commits)

Apply this format to all Git commits—even without invoking a commit skill (`commit-moonshot`, `kernel-commit`)—unless the user explicitly requests another language or format.

- **No single-line commits**: Always include a subject and a body. Pass multiline bodies via a UTF-8 file (`git commit -F <file>`), never shell string interpolation.
- **Atomic per-task commits**: Split unrelated changes (e.g., docs/plans, core features, refactors, data/tests) into separate logical commits instead of lumping them together.
- **Subject format**: `type(scope): concise Korean summary` (Conventional Commits prefix, ≤96 chars; keep code identifiers, paths, and commands verbatim).
- **Required body sections** (written in Korean from the actual staged diff; never a bare file list):
  - `[배경 및 목적]`: Reason and evidence for the change (issue, review, doc, or bug).
  - `[주요 변경 내역]`: Key files, symbols, and concrete behavior changes.
  - `[계약·불변조건]` *(when applicable)*: Architecture, compatibility, security, or data-integrity invariant changes.
  - `[검증 상태]`: Exact commands run (`typecheck`, `build`, `test`) with results (`PASS`/counts), plus unrun checks or verification limits (`NOT_RUN`).
- **Message-only amends**: Preserve the original `tree` and parent chain. Never force-push already-pushed commits without explicit user approval.
