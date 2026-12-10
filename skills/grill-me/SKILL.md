---
name: grill-me
description: Relentless, structured pre-execution requirements interview that breaks an ambiguous idea or large feature into a decision tree, resolves open trade-offs round-by-round, and outputs a concise lossless request/spec ready for Moonshot Relay (`relay run --request-file` or `--contract`).
---

# Grill Me (Pre-Relay Design Tree Interview)

Clarify ambiguous requirements and hidden architectural trade-offs *before* starting autonomous execution (`relay run`), so `preparation` and worker turns do not waste budget on unresolved product decisions.

## Core Rules

1. **Resolve Facts from the Codebase First:** Never ask the user a question that can be answered by reading the repository (`AGENTS.md`, `docs/SOT.md`, existing schemas/code). Inspect first, ask only genuine decisions.
2. **Map the Decision Tree:** Identify every open branch where different answers change user-visible behavior, data contracts, security boundaries, or acceptance criteria.
3. **Interview Round-by-Round (Unblocked Frontier):** Ask concise, high-signal questions (1–3 closely related decisions per round) with a recommended default and concrete trade-offs. Stop as soon as all outcome-changing branches are settled.
4. **Do Not Start Coding:** This skill ends with a confirmed specification/request artifact—never jump into implementation unless the user explicitly asks to execute.

## Workflow

1. **Ground in Repo Reality**
   - Inspect relevant files/docs to separate known constraints from open questions.
2. **Walk the Decision Tree**
   - Cover only applicable axes: scope/non-goals, user-visible behavior & edge cases, data/schema/API contract, security/permission boundaries, and objective verification criteria (what commands or checks prove done).
   - Challenge vague phrases ("make it fast", "handle errors nicely") into testable criteria.
3. **Emit a Lossless Handoff Spec**
   - Once decisions are settled, output a concise structured spec containing:
     - **Objective & Non-Goals**
     - **Confirmed Decisions** (numbered list of exact choices made)
     - **Contracts / Invariants** (files, schemas, compatibility constraints)
     - **Verification Criteria** (exact commands or observable proofs)
   - Offer to save this verbatim to a run-scoped request file (e.g., `~/.moonshot-relay/requests/<task-id>.md`) for `relay run --request-file <file>` or into a contract directory (`SOT.md`, `ExecPlan.md`, `verification-contract.yaml`).
