import type { ConditionalNote, VerificationCheckSummary } from '../contracts/policy.js';
import type { SliceDefinition, TaskContract } from '../contracts/task-contract.js';
import type { WorkerExecutionError, WorkerSignal } from '../contracts/worker-contract.js';

export type ContextTarget = 'worker' | 'jev';

export interface RunContext {
  target: ContextTarget;
  contract: TaskContract;
  activeSlice: SliceDefinition | null;
  completedSliceIds: readonly string[];
  startBaselineSha: string;
  verifiedCheckpointSha: string | null;
  lastAttemptCommitSha?: string | null;
  contextTokens?: number | null;
  independentBoundary?: boolean;
  trigger?: string | null;
  executionError?: WorkerExecutionError | null;
  workerSignal?: WorkerSignal | null;
  rawWorkerMessage?: string | null;
  changedPaths?: readonly string[];
  mutatedPaths?: readonly string[];
  verificationChecks?: readonly VerificationCheckSummary[];
  unsettledInfo?: {
    inFlightAttemptId: string | null;
    haltReason: string | null;
    readOnlyInspectionOnly: boolean;
  } | null;
  conditionalNotes: readonly ConditionalNote[];
  directive: string;
}

const renderBullets = (items: readonly string[]): string[] => (
  items.length > 0 ? items.map((item) => `- ${item}`) : ['- (none)']
);

const renderChecks = (checks: readonly VerificationCheckSummary[]): string[] => {
  if (checks.length === 0) return [];
  const lines: string[] = ['### Verification Results'];
  for (const check of checks) {
    lines.push(
      `- [${check.passed ? 'PASS' : 'FAIL'}] \`${check.command}\` (exit=${check.exitCode ?? 'null'}, timedOut=${check.timedOut})`,
    );
    if (!check.passed) {
      if (check.stderrExcerpt) lines.push(`  stderr: ${check.stderrExcerpt.replace(/\s+/g, ' ').slice(0, 400)}`);
      if (check.stdoutExcerpt) lines.push(`  stdout: ${check.stdoutExcerpt.replace(/\s+/g, ' ').slice(0, 400)}`);
    }
  }
  return lines;
};

/**
 * Single shared prompt/context renderer for coding worker turns and Jev judgments.
 * Guarantees contract terms, Git baselines, observed facts, and conditional notes
 * are never dropped across initial turns, transitions, pivots, or resumes.
 */
export function renderRunContext(ctx: RunContext): string {
  const lines: string[] = [];

  const objectiveHeadline = ctx.contract.objective.replace(/\s+/g, ' ').trim().slice(0, 80);
  const workerHeader = ctx.activeSlice
    ? `# [Relay] ${ctx.contract.taskId}/${ctx.activeSlice.sliceId} — ${objectiveHeadline}`
    : `# [Relay] ${ctx.contract.taskId} — ${objectiveHeadline}`;

  lines.push(
    ctx.target === 'jev'
      ? '# Moonshot Relay v2 — Jev Judgment Context (Read-Only)'
      : workerHeader,
  );
  lines.push('');

  lines.push('## Task Contract');
  lines.push(`- Task ID: ${ctx.contract.taskId}`);
  if (ctx.contract.contractDir) {
    lines.push(`- Contract Directory: ${ctx.contract.contractDir}`);
  }
  if (ctx.contract.projectSotPaths && ctx.contract.projectSotPaths.length > 0) {
    lines.push('### Project Reference Docs (Read Live From Worktree)');
    lines.push(...renderBullets(ctx.contract.projectSotPaths));
  }
  if (ctx.contract.sotMarkdown) {
    lines.push('### Task SOT');
    lines.push(ctx.contract.sotMarkdown);
  } else {
    lines.push(`- Objective: ${ctx.contract.objective}`);
    lines.push('### Acceptance Criteria');
    lines.push(...renderBullets(ctx.contract.acceptanceCriteria));
    lines.push('### Constraints');
    lines.push(...renderBullets(ctx.contract.constraints));
    lines.push('### Non-Goals');
    lines.push(...renderBullets(ctx.contract.nonGoals));
  }
  if (ctx.contract.execPlanMarkdown) {
    lines.push('### Execution Plan');
    lines.push(ctx.contract.execPlanMarkdown);
  }
  lines.push('');

  lines.push('## Git & Session State');
  lines.push(`- Start Baseline SHA: ${ctx.startBaselineSha}`);
  lines.push(`- Verified Checkpoint SHA: ${ctx.verifiedCheckpointSha ?? 'none (start baseline only)'}`);
  if (ctx.lastAttemptCommitSha) {
    lines.push(`- Last Attempt Commit SHA: ${ctx.lastAttemptCommitSha}`);
  }
  lines.push(
    `- Completed Slices: ${ctx.completedSliceIds.length > 0 ? ctx.completedSliceIds.join(', ') : '(none)'}`,
  );
  if (ctx.contextTokens !== undefined && ctx.contextTokens !== null) {
    lines.push(`- Observed Context Tokens: ${ctx.contextTokens}`);
  }
  if (ctx.independentBoundary !== undefined) {
    lines.push(`- Next Slice Independent Boundary: ${ctx.independentBoundary}`);
  }
  lines.push('');

  lines.push('## Active Target');
  const completedSet = new Set(ctx.completedSliceIds);
  const sliceRoadmap = ctx.contract.slices.map((slice) => {
    if (completedSet.has(slice.sliceId)) return `[done] ${slice.sliceId}`;
    if (ctx.activeSlice?.sliceId === slice.sliceId) return `[active] ${slice.sliceId}`;
    return `[pending] ${slice.sliceId}`;
  });
  lines.push(`- Slice Roadmap: ${sliceRoadmap.join(' -> ')}`);
  if (ctx.activeSlice) {
    const label = ctx.activeSlice.title && ctx.activeSlice.title !== ctx.activeSlice.sliceId
      ? `${ctx.activeSlice.sliceId} — ${ctx.activeSlice.title}`
      : ctx.activeSlice.sliceId;
    lines.push(`- Slice: ${label}`);
    if (ctx.activeSlice.objective && ctx.activeSlice.objective !== ctx.activeSlice.sliceId) {
      lines.push(`- Slice Objective: ${ctx.activeSlice.objective}`);
    }
    if (ctx.activeSlice.targetPaths.length > 0) {
      lines.push(`- Target Paths: ${ctx.activeSlice.targetPaths.join(', ')}`);
    }
  } else {
    lines.push('- Phase: final_gate (all slices completed)');
  }
  lines.push('');

  const hasFacts = Boolean(
    ctx.trigger
    || ctx.executionError
    || ctx.workerSignal
    || ctx.rawWorkerMessage
    || (ctx.changedPaths && ctx.changedPaths.length > 0)
    || (ctx.mutatedPaths && ctx.mutatedPaths.length > 0)
    || (ctx.verificationChecks && ctx.verificationChecks.length > 0)
    || ctx.unsettledInfo,
  );
  if (hasFacts) {
    lines.push('## Latest Observed Facts');
    if (ctx.trigger) {
      lines.push(`- Trigger: ${ctx.trigger}`);
    }
    if (ctx.unsettledInfo) {
      lines.push(
        `- Settlement Status: UNCONFIRMED (inFlightAttemptId=${ctx.unsettledInfo.inFlightAttemptId ?? 'none'}, haltReason=${ctx.unsettledInfo.haltReason ?? 'none'}, readOnlyInspectionOnly=${ctx.unsettledInfo.readOnlyInspectionOnly})`,
      );
    }
    if (ctx.executionError) {
      lines.push(`- Execution Error: [${ctx.executionError.code}] ${ctx.executionError.message}`);
    }
    if (ctx.workerSignal) {
      lines.push(`- Worker Signal: status=${ctx.workerSignal.status}, summary=${ctx.workerSignal.summary}`);
    }
    if (ctx.rawWorkerMessage && !ctx.workerSignal) {
      lines.push(`- Raw Worker Message: ${ctx.rawWorkerMessage.slice(0, 600)}`);
    }
    if (ctx.changedPaths && ctx.changedPaths.length > 0) {
      lines.push(`- Changed Paths: ${ctx.changedPaths.join(', ')}`);
    }
    if (ctx.mutatedPaths && ctx.mutatedPaths.length > 0) {
      lines.push(`- Verification Mutated Paths: ${ctx.mutatedPaths.join(', ')}`);
    }
    if (ctx.verificationChecks && ctx.verificationChecks.length > 0) {
      lines.push(...renderChecks(ctx.verificationChecks));
    }
    lines.push('');
  }

  if (ctx.conditionalNotes.length > 0) {
    lines.push('## Conditional Failure Notes (Revisit If Conditions Change)');
    for (const note of ctx.conditionalNotes) {
      lines.push(
        `- Approach: ${note.approach} | Condition: ${note.condition} | Revisit only if: ${note.revisitIf}`,
      );
    }
    lines.push('');
  }

  lines.push('## Active Directive');
  lines.push(ctx.directive);
  lines.push('');

  if (ctx.target === 'worker') {
    lines.push('## Output Contract');
    lines.push('Return JSON matching `WorkerSignal`: `{ "status": "continue" | "ready" | "question", "summary": "..." }`.');
    lines.push('- Use `continue` if more implementation turns are needed in this slice.');
    lines.push('- Use `ready` when the slice is ready for Host verification (all code/formatting changes finished).');
    lines.push('- Use `question` only if a requirement or design question cannot be resolved locally.');
  } else {
    lines.push('## Jev Output Contract');
    lines.push('Inspect the worktree read-only and return JSON `{ "decision": ... }` matching one action variant:');
    if (ctx.trigger === 'final_acceptance_review') {
      lines.push('- `{ "action": "approve_completion", "summary": "..." }` (when all SOT acceptance criteria, constraints, and non-goals are satisfied)');
    }
    lines.push('- `{ "action": "continue_session", "directive": "...", "note": null | { "approach", "condition", "revisitIf" } }`');
    lines.push('- `{ "action": "new_session", "workspace": "keep" | "restore_checkpoint", "directive": "...", "note": null | { "approach", "condition", "revisitIf" } }`');
    lines.push('- `{ "action": "ask_user", "question": "..." }`');
    lines.push('- `{ "action": "pause_blocked", "reason": "..." }`');
    lines.push('Do not invent ungrounded restores. Resolve worker questions from repo/contract via `continue_session` whenever possible.');
  }

  return lines.join('\n');
}
