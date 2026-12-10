---
name: explain-diff-html
description: Generate a self-contained interactive HTML walkthrough of a code change, git diff, squashed relay commit (startBaselineSha..finalCommitSha), branch, or PR using the bundled scripts/render.py renderer.
---

# Explain Diff HTML

Produce a grounded, self-contained HTML explanation page for human review (ideal before `relay resume --run-id <id> --land` or PR merge).

## Scope & Boundaries

- Use when the user asks for a rich visual/HTML explanation of an existing diff, commit range, branch, or PR.
- Do **not** edit application source code or claim to publish directly to Notion or external wikis.
- For defect/invariant red-team auditing, use `adversarial-review`; for security/fail-open auditing, use `security-diff-review`.

## Workflow

1. **Inspect Actual Diff & Context First**
   - Read the exact git diff (`git diff <base>..<head>` or `git show <finalCommitSha>`) and surrounding source files.
   - Never describe behavior not grounded in the inspected diff or source.
2. **Author a JSON Content Spec**
   - Prepare 4 ordered sections: `Background`, `Intuition`, `Code`, and `Quiz` (5 medium-difficulty multiple-choice questions with `correct` options).
   - Include `title`, optional `subtitle`, `slug`, `sections`, and `quiz`.
   - Use concrete small examples and the renderer's HTML classes inside section `html` fields: `<pre>` for code, `.diagram`/`.flow`/`.box`/`.box.fail` for diagrams (no ASCII diagrams), `.callout` for edge cases/invariants, and plain `<table>` for comparisons.
3. **Render with Bundled Script**
   - Run `python3 scripts/render.py <spec.json> -o <output.html>` from this skill directory.
   - Let `scripts/render.py` own HTML/CSS/JS scaffolding, table of contents, and quiz option randomization; never hand-write boilerplate.
4. **Return Verified Paths**
   - Report the generated JSON spec path and HTML output path, plus any scope or rendering limitations.

## Hard Stops

- Never copy secrets, credentials, private tokens, or unrelated personal data into the spec or HTML.
- If the diff or Python renderer is unavailable, report the exact blocker instead of fabricating an explanation.
