---
name: skill-eval
description: Evaluate and ablate agent skills (`skills/*/SKILL.md`) using paired with-vs-without pass/fail cases and trigger accuracy checks to verify real value and prune dead-weight scaffolding.
---

# Skill Eval & Ablation

Measure whether a skill actually improves agent outcomes over baseline before keeping it in a minimal harness, and detect expired "capability uplift" skills after model upgrades.

## Core Principles

- **Paired Ablation Over Vibes:** Never judge a skill by reading prose alone. Compare **Baseline (without skill)** vs **Treatment (with skill)** on identical prompts and repos.
- **Trigger Hygiene:** Test both **positive triggers** (should activate) and **negative / near-miss triggers** (should *not* hijack sibling skills).
- **Retire Dead Weight:** If a skill shows zero or negative pass-rate delta over baseline across representative cases, propose pruning or shrinking it into a deterministic Tier 1 sensor.

## Workflow

1. **Define a Minimal `evals.json` Case Set (3–6 Cases)**
   - Each case includes: `id`, `prompt`, `expectedTrigger` (`true` | `false`), `rubric` (binary pass/fail assertions grounded in observable outputs, files, or commands), and optional `fixtureRepo`.
   - Include at least 1 realistic failure case that motivated the skill and 1–2 near-miss negative triggers against existing skills.
2. **Run Paired Comparison (Isolated)**
   - Execute each positive case with and without the target skill under the same model/repo baseline.
   - Score strictly with binary `PASS` / `FAIL` per rubric item (no vague 1–5 subjective scores).
3. **Compute Delta & Decision**
   - **Keep / Graduate:** Clear positive pass-rate delta AND zero trigger collisions on negative cases.
   - **Refine:** Good task delta but misfires/under-triggers → tighten YAML `description` or trim `SKILL.md` bloat.
   - **Prune / Replace:** Zero/negative delta → delete dead weight or convert invariant into Host code/test (Tier 1).

## Output Format

1. **Summary Verdict:** `Keep` / `Refine` / `Prune` with exact `Baseline vs Treatment` pass counts and trigger accuracy (`TP / FP / FN`).
2. **Case Results Table:** `Case ID` | `Trigger` | `Baseline` | `With Skill` | `Evidence / Failure Mode`.
3. **Actionable Next Step:** Exact edit to `description`/`SKILL.md`, Tier 1 replacement, or deletion proposal.
