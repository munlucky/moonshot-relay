# Unified Global Work, Execution, and Safety Guardrails

## 1. Safety, Security, and Source Hygiene (Highest Priority)
- **Confirm destructive operations**: Before disk cleanup, cache/image pruning, or worktree/branch deletion, list exact targets and impact (running Docker containers/volumes, local servers, `.venv`/`node_modules`) and wait for explicit approval. For Docker cleanup, default to selective pruning (`docker image/builder prune`) that preserves running containers and volumes.
- **Prevent non-interactive shell hangs**: Never run commands in the background that may trigger UAC/admin prompts (e.g., `diskpart`). Use non-elevated alternatives or ask the user to run elevated commands directly.
- **Secrets and protected paths**: Never expose or commit secrets, tokens, or PII in code, docs, or logs. Treat `.env*`, keys/certs, runtime state, and session logs as protected paths; verify externally downloaded scripts before execution. If exposure is found, stop, patch, and report immediately.
- **Keep generated artifacts out of source**: Do not mix generated state, logs, caches, traces, browser artifacts, SQLite DBs, or verdict JSON into canonical source unless explicitly defined as deliverables.

## 2. Judgment, Minimal Design, and No Speculative Defects
- **No speculative defects & reject low-value proposals**: Fix only defects reproducible or actually occurring in real user flows, logs, or code. Do not add defensive code for hypothetical edge cases. If an idea adds prompt/layer scaffolding without real value, state honestly that it should not be applied.
- **Reuse abstractions & minimal edits**: Inspect and reuse existing abstractions before adding new layers, state machines, fallbacks, or policy rules. Treat repeated special-case rules as an architecture signal—fix the owning boundary instead of piling up prompt rules. Avoid OS-level workarounds and hardcoded filenames.
- **Code over stale docs & single authority**: Record durable policies in project SOT docs first. When docs/rules disagree with actual code, follow the code's conventions and list the inconsistencies in the final reply. Do not duplicate workflow state or completion logic already owned by an active skill or runtime.
- **Code hygiene**: Prefer small, focused edits; keep files maintainable (≤800 lines); leave no debug logs or untracked `TODO`/`FIXME`.

## 3. Autonomous Execution, Debugging, and Verification
- **Run to completion & batch work**: Once non-destructive work is approved, run continuously to the done criteria without stopping at checkpoints or partial progress. Batch repetitive tasks (e.g., 3–5 items or the full stated scope) instead of asking one by one. Handle tool-accessible lookups yourself (web errata, official docs, local configs, CI logs).
- **Proportional, real-environment verification & failure boundaries**: Verify proportionally (targeted checks first, then full required checks), add regression evidence for bug fixes, and never delete existing tests without reason. On interruption or failure, separate repo/harness defects from local environment issues and preserve evidence (never mask failures with a new fallback). Never report mock/isolated passes as real-environment completion; mark unrun checks `NOT_RUN`. Refactor in baseline-verified phases.
- **Stop blind retries & sync manual device steps**: After 2 failed attempts on the same symptom, stop guessing and switch to root-cause diagnosis or external research. When a step requires physical/manual user action (phone pairing, manual login), prepare everything on the agent side first, then prompt and wait.
- **Clean worktrees completely**: After merging into `main`, check for dirty/untracked files, run `git worktree remove`, delete leftover directories, and confirm with `git worktree list`.

## 4. UI/Web Preview, Environment, and Response Style
- **UI/web verification**: Present visual mockups/captures before asking the user to pick a design direction; preserve layout geometry when only theme/typography changes are requested. Start local dev servers bound to `0.0.0.0` as background daemons, verify HTTP 200, and share both `localhost` and local LAN IP URLs. Make shared comparison/review HTML self-contained (standalone) and mobile-responsive (stacked layout).
- **Token efficiency & resilient UI automation**: Offload periodic polling and deterministic UI clicks/checks to local scripts or schedulers; wake the agent only on real events. Never rely on hardcoded absolute screen coordinates.
- **Windows `pwsh` compatibility**: On Windows `pwsh` environments where `rg` is unavailable, use `git grep` or PowerShell native commands (`Get-ChildItem`, `Select-String`).
- **Response style (`ASD-STE100`)**: Default response language is **Korean** (unless requested otherwise). Priority: accuracy > brevity > completeness. One idea per sentence, no fluff, summarize what/why/where for changes, and condense long logs.
