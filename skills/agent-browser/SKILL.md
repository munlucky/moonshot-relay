---
name: agent-browser
description: Token-efficient real-browser UI verification and accessibility/state audit using the agent-browser CLI (open, snapshot with compact @refs, click/fill, screenshot, console/DOM checks). Use for pre-land frontend verification or live web app debugging.
---

# Browser UI Verification (`agent-browser`)

Verify web UI behavior, visual states, and accessibility against a real running app using the `agent-browser` CLI (compact accessibility snapshots with `@ref` tags instead of raw DOM dumps).

## Prerequisites

- Confirm `agent-browser` is available (`command -v agent-browser`). If missing, report the blocker and suggest `npm install -g agent-browser && agent-browser install` rather than fabricating UI verification results.
- For full version-matched command patterns, run `agent-browser skills get core` (or `--full`) on demand.

## Workflow

1. **Reconnaissance First (`open` → `snapshot`)**
   - Navigate to the target URL (`agent-browser open <url>`).
   - Capture the compact element tree (`agent-browser snapshot`) and locate interactive elements by `@ref` (e.g., `@e1`) or semantic locators (`agent-browser find role|text|label|testid ...`). Never rely on hardcoded screen coordinates.
2. **Exercise Core User Flows & Edge States**
   - Drive the real UI with `click`, `fill`, `press`, `select`, `wait`, and re-`snapshot` after state transitions.
   - Check missing/broken UI states: loading, empty, error, long text overflow, keyboard navigation (`Tab`/`Enter`), and mobile vs. desktop viewport behavior.
3. **Capture Objective Evidence**
   - Save visual proof with `agent-browser screenshot <path>` and inspect DOM/style/state via `agent-browser get text|html|url|styles` or `agent-browser is visible|enabled|checked`.
   - Check for console/runtime errors via `agent-browser eval` or app logs.
4. **Clean Up Browser Session**
   - Always close sessions (`agent-browser close`) when finished so background browser processes do not linger.

## Output Format

- **Target URL & Viewport(s) Tested**
- **Verified Flows (PASS / FAIL)** with exact observed DOM/text/URL evidence and screenshot paths
- **UI / A11y / State Issues (P1 / P2)** with reproduction steps and minimal fix direction
- **Unverified Scope (`NOT_RUN`)** for anything blocked by auth, missing server, or environment limits
