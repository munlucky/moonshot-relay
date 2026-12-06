---
name: moonshot-relay
description: Run autonomous coding tasks through the standalone Moonshot Relay CLI (`relay`). Trigger on `/moonshot-relay`, `/mr`, or when the user asks to execute, monitor, or resume a task with Moonshot Relay.
---

# Moonshot Relay (`relay`)

Thin chat entrypoint for the standalone Moonshot Relay Host CLI (`relay` installed at `~/.moonshot-relay`).
The `relay` process owns Worktree isolation, Codex worker turns, Host verification, Jev judgment, budget control, and safe landing. Do **not** recreate a manual execution/recovery loop in chat or invoke v1 Kernel commands.

## Procedure

1. **Confirm target repository and task scope**
   - Identify `--repo <dir>` (default: current workspace root).
   - Check whether the target repo already has project-level SOT/spec/architecture docs (e.g. `docs/SOT.md`, `docs/PRD.md`, `docs/SPEC.md`, `AGENTS.md`, active plan docs) — do **not** assume a fixed filename or copy them into the task SOT; reference their live repo-relative paths via `projectSot` in `verification-contract.yaml`.
   - If the user already has a contract directory (`SOT.md`, `ExecPlan.md`, `verification-contract.yaml`), use it directly.
   - Otherwise, create a run-scoped contract directory outside tracked repository files (e.g. `~/.moonshot-relay/contracts/<task-id>/`) containing:
     - `SOT.md`: Free-form Markdown (Korean or English; passed verbatim to SQLite & `RunContext` with zero regex parsing). Clearly state objective, acceptance criteria, constraints, and non-goals.
     - `ExecPlan.md`: Free-form Markdown slice roadmap (passed verbatim; list slices matching `verification-contract.yaml` slice IDs).
     - `verification-contract.yaml`: Sole machine-readable contract:
       - `taskId`: run/task identifier
       - `projectSot` *(optional)*: repo-relative path or list of paths to live project SOT/reference docs in the target repo
       - `slices.<slice-id>`: ordered slices with real executable `commands` (or `skipVerification: true` for investigation/doc/device tasks without meaningful shell tests — Jev's mandatory `final_acceptance_review` will verify SOT criteria read-only before completion)
       - `finalGate` *(optional)*: include only for multi-slice integration checks; omit for single-slice runs (identical single-slice `finalGate` commands are deduplicated automatically)

2. **Execute via `relay` CLI**
   - Pass `--agent` matching your current host client by default (`codex` in Codex, `claude` in Claude Code, `agy` in Antigravity, `qwen` in Qwen Code, `ade` in Ade) unless the user explicitly asks for another agent.
   - Start a new run (always pass the original repository path to `--repo`; never pass a `~/.moonshot-relay/worktrees/...` path—use `--base-ref <commit-sha>` to build on an unlanded run):
     ```sh
     relay run --repo <repo-dir> --contract <contract-dir> [--agent <codex|claude|agy|qwen|ade>] [--base-ref <ref>] [--model <id>] [--effort <level>] [--land] [--target-branch <branch>] --json
     ```
   - Check status:
     ```sh
     relay status [--run-id <id>] --json
     ```
   - Clean up a completed/stopped worktree when no longer needed:
     ```sh
     relay clean --run-id <id> --json
     ```

3. **Handle pause/halt states faithfully**
   - `completed`: Report `runId`, `finalCommitSha`, `landed`, `totalModelCalls`, and verification summary.
   - `paused_clarification`: Show Jev's exact question (`lastJevReport.decision.question`) to the user. After the user answers, resume:
     ```sh
     relay resume --run-id <id> --answer "<user-answer>" [--land] --json
     ```
   - `halted_unsettled`: Report `haltReason` and inspect first if needed (`relay resume --run-id <id> --json` without `--confirm-settled`). **Never** pass `--confirm-settled` until the user confirms prior execution has settled.
   - `paused_blocked` / `paused_judge_unavailable` / `halted_budget`: Report the exact `haltReason` and `lastJevReport`. Resume only when the user requests it (`relay resume --run-id <id> --json`).

## Rules
- Never mutate `~/.moonshot-relay/relay.sqlite` or worktree internals directly.
- Never fabricate passing verification commands (`exit 0` placeholders), bare `git diff --check`-only slices, or throwaway keyword-counting scripts (`verify_report.py`) just to satisfy YAML — use real project checks (`typecheck`, `build`, `test`) for code tasks, or `skipVerification: true` (backed by Jev `final_acceptance_review`) for non-code/investigation tasks.
- Pass `--land` only when the user wants the verified squashed commit landed onto the target branch.
- Reference: `~/.moonshot-relay/docs/USAGE.md` and `~/.moonshot-relay/docs/SOT.md`.
