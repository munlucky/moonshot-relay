---
name: moonshot-relay
description: Run autonomous coding tasks through the standalone Moonshot Relay CLI (`relay`). Trigger on `/moonshot-relay`, `/mr`, or when the user asks to execute, monitor, or resume a task with Moonshot Relay.
---

# Moonshot Relay (`relay`)

Thin chat entrypoint for the standalone Moonshot Relay Host CLI (`relay` installed at `~/.moonshot-relay`).
The `relay` process owns preparation (`preparation` phase), Worktree isolation, read-only investigation (`investigate`), Jev judgment, selective advisor escalation, coding worker turns, Host verification, budget control, and safe landing. Do **not** recreate a manual execution/clarification loop in chat or invoke v1 Kernel commands.

## Procedure

1. **Pass user request (and any existing contract/decisions) losslessly to `relay`**
   - Identify `--repo <dir>` (default: current workspace root).
   - Do **not** invent ungrounded acceptance criteria or unilaterally resolve open product/scope/security decisions in chat before calling `relay`.
   - Write the user's raw request, referenced docs, and any already-confirmed decisions verbatim to a run-scoped request file outside tracked repo files (e.g. `~/.moonshot-relay/requests/<task-id>.md`), and pass `--request-file <file>`.
   - If the user already has a contract directory (`SOT.md`, `ExecPlan.md`, `verification-contract.yaml`), pass `--contract <dir>` (alone for direct execution, or alongside `--request-file <file>` to review it as a draft in `preparation`).

2. **Execute via `relay` CLI**
   - Pass `--agent` matching your current host client by default (`codex`, `claude`, `agy`, `qwen`, `ade`) unless the user requests another agent.
   - Start a new run (always pass the original repository path to `--repo`; never pass a `~/.moonshot-relay/worktrees/...` path — use `--base-ref <commit-sha>` to build on an unlanded run):
     ```sh
     relay run --repo <repo-dir> (--request-file <file> | --contract <contract-dir>) [--agent <codex|claude|agy|qwen|ade>] [--base-ref <ref>] [--model <id>] [--effort <level>] [--worker-model <id>] [--jev-model <id>] [--advisor-model <id>] [--advisor-effort <level>] [--land] [--target-branch <branch>] --json
     ```
   - Check status:
     ```sh
     relay status [--run-id <id>] --json
     ```
   - Clean up a completed/stopped worktree when no longer needed:
     ```sh
     relay clean --run-id <id> --json
     ```

3. **Relay pause/halt states and user answers faithfully**
   - `completed`: Report `runId`, `finalCommitSha`, `landed`, `totalModelCalls`, and verification summary.
   - `paused_clarification`: Show Jev's exact question (`lastJevReport.decision.question`) to the user without editorializing. After the user answers, pass the answer back to Jev via `resume`:
     ```sh
     relay resume --run-id <id> --answer "<user-answer>" [--land] --json
     ```
   - `halted_unsettled`: Report `haltReason` and inspect first if needed (`relay resume --run-id <id> --json` without `--confirm-settled`). **Never** pass `--confirm-settled` until the user confirms prior execution has settled.
   - `paused_blocked` / `paused_judge_unavailable` / `halted_budget`: Report the exact `haltReason` and `lastJevReport`. Resume only when the user requests it (`relay resume --run-id <id> --json`).

## Rules
- Never mutate `~/.moonshot-relay/relay.sqlite` or worktree internals directly.
- Never run `relay run` when the user only asked for discussion or a plan without execution intent.
- Pass `--land` only when the user wants the verified squashed commit landed onto the target branch.
- Reference: `~/.moonshot-relay/docs/USAGE.md` and `~/.moonshot-relay/docs/SOT.md`.
