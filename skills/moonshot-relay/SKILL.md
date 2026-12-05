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
   - If the user already has a contract directory (`SOT.md`, `ExecPlan.md`, `verification-contract.yaml`), use it directly.
   - Otherwise, create a run-scoped contract directory outside tracked repository files (e.g. `~/.moonshot-relay/contracts/<task-id>/`) containing:
     - `SOT.md`: `## Objective`, `## Acceptance Criteria`, `## Constraints`, `## Non-Goals`
     - `ExecPlan.md`: `## Slice 1: <slice-id> — <title>` with `- objective:`, `- targetPaths:`, `- independentBoundary:`
     - `verification-contract.yaml`: `taskId`, `slices.<slice-id>.commands`, and `finalGate.commands` with real executable verification commands

2. **Execute via `relay` CLI**
   - Pass `--agent` matching your current host client by default (`codex` in Codex, `claude` in Claude Code, `agy` in Antigravity) unless the user explicitly asks for another agent.
   - Start a new run (always pass the original repository path to `--repo`; never pass a `~/.moonshot-relay/worktrees/...` path—use `--base-ref <commit-sha>` to build on an unlanded run):
     ```sh
     relay run --repo <repo-dir> --contract <contract-dir> [--agent <codex|claude|agy>] [--base-ref <ref>] [--model <id>] [--effort <level>] [--land] [--target-branch <branch>] --json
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
- Never fabricate passing verification commands (e.g. `exit 0` placeholders) when real project checks (`typecheck`, `build`, `test`) exist.
- Pass `--land` only when the user wants the verified squashed commit landed onto the target branch.
- Reference: `~/.moonshot-relay/docs/USAGE.md` and `~/.moonshot-relay/docs/SOT.md`.
