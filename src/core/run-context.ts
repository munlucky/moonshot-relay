import type { ConditionalNote, VerificationCheckSummary } from '../contracts/policy.js';
import type { SliceDefinition, TaskContract } from '../contracts/task-contract.js';
import type { WorkerExecutionError, WorkerSignal } from '../contracts/worker-contract.js';
import type { ExecutionPhase } from '../storage/run-store.js';
import type { ModelBudgetSnapshot } from './model-gateway.js';

export type ActiveModelRole = 'worker' | 'jev' | 'advisor' | 'investigation';

export interface ActiveModelMeta {
  role: ActiveModelRole;
  model: string | null;
  effort: string | null;
}

export type ContextTarget = 'worker' | 'jev';

export type JevAction =
  | 'approve_completion'
  | 'continue_session'
  | 'new_session'
  | 'investigate'
  | 'begin_execution'
  | 'consult_advisor'
  | 'ask_user'
  | 'pause_blocked';

export interface InvestigationContextEntry {
  callId: string;
  trigger: string;
  reportText: string | null;
  errorMessage: string | null;
}

export interface ClarificationContextEntry {
  questionId: string;
  questionText: string;
  answerText: string | null;
}

interface RunContextCommon {
  runId?: string;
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
  investigations?: readonly InvestigationContextEntry[];
  clarifications?: readonly ClarificationContextEntry[];
  allowAdvisorEscalation?: boolean;
  advisorEscalationQuestion?: string | null;
  unsettledInfo?: {
    inFlightAttemptId: string | null;
    haltReason: string | null;
    readOnlyInspectionOnly: boolean;
  } | null;
  conditionalNotes: readonly ConditionalNote[];
  callBudget?: ModelBudgetSnapshot | null;
  activeModelMeta?: ActiveModelMeta | null;
  directive: string;
}

export interface PreparationRunContext extends RunContextCommon {
  executionPhase: 'preparation';
  target: 'jev';
  runId: string;
  requestText: string | null;
  requestSource: string | null;
  draftContract: TaskContract | null;
  contract?: null;
  activeSlice?: null;
  completedSliceIds?: readonly string[];
}

export interface ExecutionRunContext extends RunContextCommon {
  executionPhase?: 'slice_execution' | 'final_gate';
  target: ContextTarget;
  contract: TaskContract;
  activeSlice: SliceDefinition | null;
  completedSliceIds: readonly string[];
}

export type RunContext = PreparationRunContext | ExecutionRunContext;

/**
 * Single authority for computing allowed Jev actions from observed execution facts.
 * Prompt rendering, JSON schema generation, response parsing, and action dispatch all
 * consume this exact set.
 */
export function getAllowedJevActions(input: {
  executionPhase: ExecutionPhase;
  trigger?: string | null;
  allowAdvisorEscalation?: boolean;
}): readonly JevAction[] {
  const base: JevAction[] = input.executionPhase === 'preparation'
    ? ['investigate', 'ask_user', 'pause_blocked', 'begin_execution']
    : input.executionPhase === 'final_gate' && input.trigger === 'final_acceptance_review'
      ? ['approve_completion', 'continue_session', 'new_session', 'investigate', 'ask_user', 'pause_blocked']
      : ['continue_session', 'new_session', 'investigate', 'ask_user', 'pause_blocked'];
  if (input.allowAdvisorEscalation === true) {
    return [...base, 'consult_advisor'];
  }
  return base;
}

export function resolveContextExecutionPhase(ctx: RunContext): ExecutionPhase {
  if (ctx.executionPhase) return ctx.executionPhase;
  return ctx.activeSlice ? 'slice_execution' : 'final_gate';
}

const renderBullets = (items: readonly string[]): string[] => (
  items.length > 0 ? items.map((item) => `- ${item}`) : ['- (none)']
);

const renderContractBody = (contract: TaskContract, heading: string): string[] => {
  const lines: string[] = [heading];
  lines.push(`- Task ID: ${contract.taskId}`);
  if (contract.contractDir) {
    lines.push(`- Contract Directory: ${contract.contractDir}`);
  }
  if (contract.projectSotPaths && contract.projectSotPaths.length > 0) {
    lines.push('### Project Reference Docs (Read Live From Worktree)');
    lines.push(...renderBullets(contract.projectSotPaths));
  }
  if (contract.sotMarkdown) {
    lines.push('### Task SOT');
    lines.push(contract.sotMarkdown);
  } else {
    lines.push(`- Objective: ${contract.objective}`);
    lines.push('### Acceptance Criteria');
    lines.push(...renderBullets(contract.acceptanceCriteria));
    lines.push('### Constraints');
    lines.push(...renderBullets(contract.constraints));
    lines.push('### Non-Goals');
    lines.push(...renderBullets(contract.nonGoals));
  }
  if (contract.execPlanMarkdown) {
    lines.push('### Execution Plan');
    lines.push(contract.execPlanMarkdown);
  }
  return lines;
};

export function renderRuntimeCallMetaSection(input: {
  callBudget?: ModelBudgetSnapshot | null;
  activeModelMeta?: ActiveModelMeta | null;
}): string {
  const lines: string[] = [];
  if (!input.callBudget && !input.activeModelMeta) return '';
  lines.push('## Call Budget & Active Model');
  if (input.callBudget) {
    lines.push(
      `- Current Window Model Calls (including this call): ${input.callBudget.windowCallsUsed} / ${input.callBudget.windowMaxCalls} (${input.callBudget.windowCallsRemaining} remaining after this call)`,
    );
    lines.push(`- Cumulative Run Model Calls (across resumes): ${input.callBudget.cumulativeTotalCalls}`);
  }
  if (input.activeModelMeta) {
    lines.push(
      `- Active Role Config: role=${input.activeModelMeta.role}, model=${input.activeModelMeta.model ?? '(default)'}, effort=${input.activeModelMeta.effort ?? '(default)'}`,
    );
  }
  return lines.join('\n');
}

const indentBlock = (text: string, prefix = '    '): string[] => (
  text.split('\n').map((line) => `${prefix}${line}`)
);

const renderChecks = (checks: readonly VerificationCheckSummary[]): string[] => {
  if (checks.length === 0) return [];
  const lines: string[] = ['### Verification Results'];
  for (const check of checks) {
    const durationPart = check.durationMs !== undefined ? `, durationMs=${check.durationMs}` : '';
    lines.push(
      `- [${check.passed ? 'PASS' : 'FAIL'}] \`${check.command}\` (exit=${check.exitCode ?? 'null'}, timedOut=${check.timedOut}${durationPart})`,
    );
    if (check.logPersistError) {
      lines.push(`  log persistence error: ${check.logPersistError}`);
    }
    if (!check.passed) {
      if (check.stderrLogPath) {
        const label = check.stderrFileTruncated ? 'stderr log (truncated at cap)' : 'stderr full log';
        lines.push(`  ${label}: ${check.stderrLogPath}`);
      }
      if (check.stderrExcerpt) {
        lines.push('  stderr excerpt:');
        lines.push(...indentBlock(check.stderrExcerpt));
      }
      if (check.stdoutLogPath) {
        const label = check.stdoutFileTruncated ? 'stdout log (truncated at cap)' : 'stdout full log';
        lines.push(`  ${label}: ${check.stdoutLogPath}`);
      }
      if (check.stdoutExcerpt) {
        lines.push('  stdout excerpt:');
        lines.push(...indentBlock(check.stdoutExcerpt));
      }
    }
  }
  return lines;
};

const renderActionHint = (action: JevAction): string => {
  switch (action) {
    case 'approve_completion':
      return '- `{ "action": "approve_completion", "summary": "..." }` (when all SOT acceptance criteria, constraints, and non-goals are satisfied)';
    case 'continue_session':
      return '- `{ "action": "continue_session", "directive": "...", "note": null | { "approach", "condition", "revisitIf" } }`';
    case 'new_session':
      return '- `{ "action": "new_session", "workspace": "keep" | "restore_checkpoint", "directive": "...", "note": null | { "approach", "condition", "revisitIf" } }`';
    case 'investigate':
      return '- `{ "action": "investigate", "directive": "..." }` (run a read-only investigation and return its report before deciding)';
    case 'begin_execution':
      return '- `{ "action": "begin_execution", "contract": { "taskId"?, "objective", "sotMarkdown"?, "execPlanMarkdown"?, "projectSotPaths"?, "slices": [{ "sliceId", "objective", "verificationCommands"?, "skipVerification"? }], "finalGateCommands"?, "finalGateSkipVerification"? } }` (activate the finalized contract and start implementation)';
    case 'consult_advisor':
      return '- `{ "action": "consult_advisor", "question": "..." }` (escalate this judgment to the configured higher-capability advisor model when reasoning over conflicting evidence or hard design trade-offs; do not use for missing files or ungrounded user preferences)';
    case 'ask_user':
      return '- `{ "action": "ask_user", "question": "..." }`';
    case 'pause_blocked':
      return '- `{ "action": "pause_blocked", "reason": "..." }`';
  }
};

/**
 * Single shared prompt/context renderer for coding worker turns and Jev judgments.
 * Guarantees contract terms (or preparation request/draft), Git baselines, observed facts,
 * investigation reports, clarifications, and conditional notes are never dropped.
 */
export function renderRunContext(ctx: RunContext): string {
  const lines: string[] = [];
  const phase = resolveContextExecutionPhase(ctx);

  if (ctx.executionPhase === 'preparation') {
    const sourceLabel = ctx.requestSource ?? 'inline request';
    lines.push(`# Moonshot Relay v2 — Preparation Judgment Context (Read-Only)`);
    lines.push(`- Run ID: ${ctx.runId}`);
    lines.push(`- Request Source: ${sourceLabel}`);
    lines.push('');

    lines.push('## Preparation Request');
    lines.push(ctx.requestText ?? '(no separate request text provided; see draft contract below)');
    lines.push('');

    if (ctx.draftContract) {
      lines.push(...renderContractBody(ctx.draftContract, '## Draft Contract (For Review — Not Yet Active)'));
      lines.push('### Draft Slices & Verification');
      for (const slice of ctx.draftContract.slices) {
        const label = slice.title && slice.title !== slice.sliceId
          ? `${slice.sliceId} — ${slice.title}`
          : slice.sliceId;
        lines.push(`- Slice \`${label}\` (seq=${slice.sequence}, independentBoundary=${slice.independentBoundary}): ${slice.objective}`);
        if (slice.targetPaths.length > 0) {
          lines.push(`  - Target Paths: ${slice.targetPaths.join(', ')}`);
        }
        if (slice.skipVerification) {
          lines.push('  - Verification: skipVerification=true');
        } else {
          lines.push(`  - Verification Commands: ${slice.verificationCommands.map((c) => `\`${c.command}\` (timeoutMs=${c.timeoutMs})`).join('; ')}`);
        }
      }
      lines.push('### Draft Final Gate');
      if (ctx.draftContract.finalGateSkipVerification) {
        lines.push('- finalGateSkipVerification=true');
      } else if (ctx.draftContract.finalGateCommands.length > 0) {
        lines.push(`- Final Gate Commands: ${ctx.draftContract.finalGateCommands.map((c) => `\`${c.command}\` (timeoutMs=${c.timeoutMs})`).join('; ')}`);
      } else {
        lines.push('- (none)');
      }
      lines.push('');
    }
  } else {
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

    lines.push(...renderContractBody(ctx.contract, '## Task Contract'));
    lines.push('');
  }

  lines.push('## Git & Session State');
  lines.push(`- Execution Phase: ${phase}`);
  lines.push(`- Start Baseline SHA: ${ctx.startBaselineSha}`);
  lines.push(`- Verified Checkpoint SHA: ${ctx.verifiedCheckpointSha ?? 'none (start baseline only)'}`);
  if (ctx.lastAttemptCommitSha) {
    lines.push(`- Last Attempt Commit SHA: ${ctx.lastAttemptCommitSha}`);
  }
  if (ctx.executionPhase !== 'preparation') {
    lines.push(
      `- Completed Slices: ${ctx.completedSliceIds.length > 0 ? ctx.completedSliceIds.join(', ') : '(none)'}`,
    );
  }
  if (ctx.contextTokens !== undefined && ctx.contextTokens !== null) {
    lines.push(`- Observed Context Tokens: ${ctx.contextTokens}`);
  }
  if (ctx.independentBoundary !== undefined) {
    lines.push(`- Next Slice Independent Boundary: ${ctx.independentBoundary}`);
  }
  lines.push('');

  lines.push('## Active Target');
  if (ctx.executionPhase === 'preparation') {
    lines.push('- Phase: preparation (no active contract or slices yet)');
  } else {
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
      if (ctx.activeSlice.skipVerification) {
        lines.push('- Slice Verification: skipVerification=true');
      } else if (ctx.activeSlice.verificationCommands.length > 0) {
        lines.push(
          `- Slice Verification Commands: ${ctx.activeSlice.verificationCommands.map((c) => `\`${c.command}\` (timeoutMs=${c.timeoutMs})`).join('; ')}`,
        );
      } else {
        lines.push('- Slice Verification Commands: (none)');
      }
    } else {
      lines.push(`- Phase: ${phase} (all slices completed)`);
    }
    if (ctx.contract.finalGateSkipVerification) {
      lines.push('- Final Gate Verification: finalGateSkipVerification=true');
    } else if (ctx.contract.finalGateCommands.length > 0) {
      lines.push(
        `- Final Gate Commands: ${ctx.contract.finalGateCommands.map((c) => `\`${c.command}\` (timeoutMs=${c.timeoutMs})`).join('; ')}`,
      );
    } else {
      lines.push('- Final Gate Commands: (none)');
    }
  }
  lines.push('');

  const runtimeMetaSection = renderRuntimeCallMetaSection({
    callBudget: ctx.callBudget ?? null,
    activeModelMeta: ctx.activeModelMeta ?? null,
  });
  if (runtimeMetaSection) {
    lines.push(runtimeMetaSection);
    lines.push('');
  }

  if (ctx.investigations && ctx.investigations.length > 0) {
    lines.push('## Investigation Reports');
    for (const inv of ctx.investigations) {
      lines.push(`### Investigation ${inv.callId} (trigger=${inv.trigger})`);
      if (inv.reportText) {
        lines.push(inv.reportText);
      }
      if (inv.errorMessage) {
        lines.push(`- Investigation Error: ${inv.errorMessage}`);
      }
    }
    lines.push('');
  }

  if (ctx.clarifications && ctx.clarifications.length > 0) {
    lines.push('## Clarification History');
    for (const q of ctx.clarifications) {
      lines.push(`- Q (${q.questionId}): ${q.questionText}`);
      lines.push(`  A: ${q.answerText ?? '(unanswered)'}`);
    }
    lines.push('');
  }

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

  if (ctx.advisorEscalationQuestion) {
    lines.push('## Advisor Escalation Question');
    lines.push(ctx.advisorEscalationQuestion);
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
    lines.push('- Use `question` when a requirement or design decision cannot be verified from the repository or contract.');
  } else {
    const allowedActions = getAllowedJevActions({
      executionPhase: phase,
      trigger: ctx.trigger ?? null,
      allowAdvisorEscalation: ctx.allowAdvisorEscalation === true,
    });
    lines.push('## Jev Output Contract');
    lines.push('Inspect the worktree read-only and return JSON `{ "decision": ... }` matching one allowed action variant:');
    for (const action of allowedActions) {
      lines.push(renderActionHint(action));
    }
    lines.push('Resolve repository or contract facts by inspecting locally or using `investigate`. Ask the user via `ask_user` only when an outcome-changing decision lacks repository or prior user authority. Do not invent ungrounded restores.');
  }

  return lines.join('\n');
}
