---
name: compound-learn
description: Distill recurring human corrections, bugs, and architectural lessons from the current session into a 3-tier routing proposal (Tier 1 deterministic sensor, Tier 2 on-demand docs/solutions or SOT invariant, Tier 3 binary eval or cross-repo skill graduation). Always proposes before writing.
---

# Compound Learn (3-Tier Lesson Routing)

Turn hard-won session corrections and debugging lessons into durable, low-bloat engineering assets so the user does not repeat the same steering in future sessions.

## Core Rules

1. **Propose First, Mutate Only on Explicit Approval:** Never write to `docs/solutions/`, `docs/SOT.md`, `AGENTS.md`, tests, or `~/.agents/skills/` until the user approves the proposed items.
2. **Never Bloat Always-Loaded Files:** Do not dump bug notes or procedural reminders into root `AGENTS.md` or global `CLAUDE.md`/`GEMINI.md`. Keep root files as concise maps (<100–200 lines).
3. **Prefer Deterministic Sensors Over Prose:** If a recurring mistake can be caught by a type, linter, schema constraint, or test assertion, route it to Tier 1 (zero prompt tokens) instead of writing a prose rule.

## Workflow

1. **Extract Recurring Friction from the Session**
   - Identify concrete moments where the user had to correct direction, a P1/P2 bug was caught in review, or a non-obvious codebase/tool trap cost multiple turns.
   - For Moonshot Relay runs, inspect `relay status --run-id <id> --timeline --json` first to extract objective failure loops, verification errors, or repeated Jev retries directly from the ledger.
   - Skip one-off typos or trivial fixes that have no future leverage.

2. **Classify Each Item into the 3-Tier Ladder**
   - **Tier 1 — Deterministic Sensor (Preferred, 0 prompt tokens):**
     - Unit/integration test, TypeScript discriminated union, lint/boundary check, or migration rollback fixture.
     - Specify the exact assertion (e.g., assert restored *model input*, not just DB row presence).
   - **Tier 2 — On-Demand Guide (`docs/solutions/<slug>.md` or 1-line `docs/SOT.md` invariant):**
     - *Project solution note (`docs/solutions/`):* Repo-specific trap or trade-off with closed-enum YAML frontmatter (`title`, `date`, `problem_type`, `component`, `severity`, `tags`) retrieved on demand via `rg` during planning/review.
     - *SOT update (`docs/SOT.md`):* Only for constitutional boundaries or invariants that govern multiple future tasks.
   - **Tier 3 — Binary Eval or Account-Root Skill Graduation:**
     - *Binary Eval:* Model judgment failure (missed ambiguity, unnecessary question, ignored conflict) → propose 1 concrete pass/fail comparison case.
     - *Account-Root Skill (`~/.agents/skills/`):* Only propose graduating a workflow to account-root if it is domain-agnostic and proven across **2+ repositories** (Rule of Two).

3. **Check for Dead Weight (Optional Pruning)**
   - Note any existing prompt rule or `docs/solutions/` entry that is now fully enforced by a Tier 1 Sensor or obsolete, and propose deleting it.

## Output Format

Present a concise numbered table of proposed actions:

| # | Lesson / Friction | Tier | Target Path | Proposed Change (1–2 lines) |
| :--- | :--- | :--- | :--- | :--- |

Then ask the user which numbered items to apply. Apply **only** the approved items.
