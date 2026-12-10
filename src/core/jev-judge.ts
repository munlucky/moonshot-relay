import type { ReadOnlyStructuredRunner } from '../adapters/codex-adapter.js';
import type { ConditionalNote } from '../contracts/policy.js';
import type { TaskContractInput } from '../contracts/task-contract.js';
import type { WorkerUsage } from '../contracts/worker-contract.js';
import {
  getAllowedJevActions,
  renderRunContext,
  resolveContextExecutionPhase,
  type JevAction,
  type RunContext,
} from './run-context.js';

export { getAllowedJevActions, type JevAction } from './run-context.js';

export type JevDecision =
  | {
      action: 'approve_completion';
      summary: string;
    }
  | {
      action: 'continue_session';
      directive: string;
      note?: ConditionalNote;
    }
  | {
      action: 'new_session';
      workspace: 'keep' | 'restore_checkpoint';
      directive: string;
      note?: ConditionalNote;
    }
  | {
      action: 'investigate';
      directive: string;
    }
  | {
      action: 'begin_execution';
      contract: TaskContractInput;
    }
  | {
      action: 'consult_advisor';
      question: string;
    }
  | {
      action: 'ask_user';
      question: string;
    }
  | {
      action: 'pause_blocked';
      reason: string;
    };

export interface JevJudgeInput {
  runId: string;
  worktreePath: string;
  context: RunContext;
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal;
  onUsage?: (usage: WorkerUsage | null) => void;
  onPromptRendered?: (prompt: string) => void;
}

export interface JevJudge {
  judge(input: JevJudgeInput): Promise<JevDecision>;
}

export interface InvestigationInput {
  runId: string;
  worktreePath: string;
  prompt: string;
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal;
  onPromptRendered?: (prompt: string) => void;
}

export interface InvestigationOutcome {
  ok: boolean;
  report: string | null;
  rawText: string | null;
  errorMessage: string | null;
  turnSettled: boolean;
  usage?: WorkerUsage | null;
}

export interface InvestigationRunner {
  investigate(input: InvestigationInput): Promise<InvestigationOutcome>;
}

export const INVESTIGATION_REPORT_JSON_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['report'],
  properties: {
    report: { type: 'string' },
  },
});

const CONDITIONAL_NOTE_SCHEMA: Record<string, unknown> = Object.freeze({
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      required: ['approach', 'condition', 'revisitIf'],
      properties: {
        approach: { type: 'string' },
        condition: { type: 'string' },
        revisitIf: { type: 'string' },
      },
    },
  ],
});

const nullableOf = (schema: Record<string, unknown>): Record<string, unknown> => ({
  anyOf: [{ type: 'null' }, schema],
});

const VERIFICATION_COMMAND_ITEM_SCHEMA = {
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      additionalProperties: false,
      required: ['command', 'timeoutMs'],
      properties: {
        command: { type: 'string' },
        timeoutMs: nullableOf({ type: 'integer' }),
      },
    },
  ],
};

const TASK_CONTRACT_INPUT_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'taskId',
    'objective',
    'acceptanceCriteria',
    'constraints',
    'nonGoals',
    'sotMarkdown',
    'execPlanMarkdown',
    'contractDir',
    'projectSotPaths',
    'finalGateCommands',
    'finalGateSkipVerification',
    'slices',
  ],
  properties: {
    taskId: nullableOf({ type: 'string' }),
    objective: { type: 'string' },
    acceptanceCriteria: nullableOf({ type: 'array', items: { type: 'string' } }),
    constraints: nullableOf({ type: 'array', items: { type: 'string' } }),
    nonGoals: nullableOf({ type: 'array', items: { type: 'string' } }),
    sotMarkdown: nullableOf({ type: 'string' }),
    execPlanMarkdown: nullableOf({ type: 'string' }),
    contractDir: nullableOf({ type: 'string' }),
    projectSotPaths: nullableOf({ type: 'array', items: { type: 'string' } }),
    finalGateCommands: nullableOf({ type: 'array', items: VERIFICATION_COMMAND_ITEM_SCHEMA }),
    finalGateSkipVerification: nullableOf({ type: 'boolean' }),
    slices: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'sliceId',
          'sequence',
          'title',
          'objective',
          'targetPaths',
          'independentBoundary',
          'skipVerification',
          'verificationCommands',
        ],
        properties: {
          sliceId: { type: 'string' },
          sequence: nullableOf({ type: 'integer' }),
          title: nullableOf({ type: 'string' }),
          objective: { type: 'string' },
          targetPaths: nullableOf({ type: 'array', items: { type: 'string' } }),
          independentBoundary: nullableOf({ type: 'boolean' }),
          skipVerification: nullableOf({ type: 'boolean' }),
          verificationCommands: nullableOf({ type: 'array', items: VERIFICATION_COMMAND_ITEM_SCHEMA }),
        },
      },
    },
  },
});

const ACTION_SCHEMA_VARIANTS: Record<JevAction, Record<string, unknown>> = {
  approve_completion: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'summary'],
    properties: {
      action: { type: 'string', enum: ['approve_completion'] },
      summary: { type: 'string' },
    },
  },
  continue_session: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'directive', 'note'],
    properties: {
      action: { type: 'string', enum: ['continue_session'] },
      directive: { type: 'string' },
      note: CONDITIONAL_NOTE_SCHEMA,
    },
  },
  new_session: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'workspace', 'directive', 'note'],
    properties: {
      action: { type: 'string', enum: ['new_session'] },
      workspace: { type: 'string', enum: ['keep', 'restore_checkpoint'] },
      directive: { type: 'string' },
      note: CONDITIONAL_NOTE_SCHEMA,
    },
  },
  investigate: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'directive'],
    properties: {
      action: { type: 'string', enum: ['investigate'] },
      directive: { type: 'string' },
    },
  },
  begin_execution: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'contract'],
    properties: {
      action: { type: 'string', enum: ['begin_execution'] },
      contract: TASK_CONTRACT_INPUT_SCHEMA,
    },
  },
  consult_advisor: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'question'],
    properties: {
      action: { type: 'string', enum: ['consult_advisor'] },
      question: { type: 'string' },
    },
  },
  ask_user: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'question'],
    properties: {
      action: { type: 'string', enum: ['ask_user'] },
      question: { type: 'string' },
    },
  },
  pause_blocked: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'reason'],
    properties: {
      action: { type: 'string', enum: ['pause_blocked'] },
      reason: { type: 'string' },
    },
  },
};

/**
 * Single JSON Schema builder driven by the allowed action set so schema variants
 * never drift from prompt rendering or runtime dispatch.
 */
export function buildJevDecisionSchema(allowedActions: readonly JevAction[]): Record<string, unknown> {
  return Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['decision'],
    properties: {
      decision: {
        anyOf: allowedActions.map((action) => ACTION_SCHEMA_VARIANTS[action]),
      },
    },
  });
}

export const JEV_DECISION_JSON_SCHEMA: Record<string, unknown> = buildJevDecisionSchema(
  getAllowedJevActions({ executionPhase: 'slice_execution' }),
);

export const JEV_FINAL_ACCEPTANCE_JSON_SCHEMA: Record<string, unknown> = buildJevDecisionSchema(
  getAllowedJevActions({ executionPhase: 'final_gate', trigger: 'final_acceptance_review' }),
);

export const JEV_PREPARATION_JSON_SCHEMA: Record<string, unknown> = buildJevDecisionSchema(
  getAllowedJevActions({ executionPhase: 'preparation' }),
);

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const nonEmptyStr = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`jev_decision_invalid_${field}`);
  }
  return value.trim();
};

const assertAllowedKeys = (obj: Record<string, unknown>, allowed: readonly string[]): void => {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`jev_decision_unexpected_field:${key}`);
    }
  }
};

const parseOptionalNote = (raw: unknown): ConditionalNote | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new Error('jev_decision_invalid_note');
  }
  assertAllowedKeys(raw, ['approach', 'condition', 'revisitIf']);
  return {
    approach: nonEmptyStr(raw.approach, 'note.approach'),
    condition: nonEmptyStr(raw.condition, 'note.condition'),
    revisitIf: nonEmptyStr(raw.revisitIf, 'note.revisitIf'),
  };
};

const extractJsonCandidate = (rawText: string): string => {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && typeof fenced[1] === 'string') {
    return fenced[1].trim();
  }
  return trimmed;
};

export function parseInvestigationReport(rawText: string): string {
  const parsed: unknown = JSON.parse(extractJsonCandidate(rawText));
  if (!isRecord(parsed)) {
    throw new Error('investigation_report_must_be_object');
  }
  assertAllowedKeys(parsed, ['report']);
  return nonEmptyStr(parsed.report, 'report');
}

export function parseJevDecision(
  rawText: string,
  options?: { allowedActions?: readonly JevAction[]; allowApproveCompletion?: boolean },
): JevDecision {
  const parsed: unknown = JSON.parse(extractJsonCandidate(rawText));
  if (!isRecord(parsed)) {
    throw new Error('jev_decision_must_be_object');
  }

  const candidate = 'decision' in parsed ? parsed.decision : parsed;
  if (!isRecord(candidate)) {
    throw new Error('jev_decision_payload_must_be_object');
  }

  const allowedSet = new Set<JevAction>(
    options?.allowedActions ?? (
      options?.allowApproveCompletion === true
        ? getAllowedJevActions({ executionPhase: 'final_gate', trigger: 'final_acceptance_review' })
        : getAllowedJevActions({ executionPhase: 'slice_execution' })
    ),
  );

  const action = candidate.action;
  if (typeof action !== 'string') {
    throw new Error(`jev_decision_unknown_action:${String(action)}`);
  }

  if (action === 'approve_completion') {
    if (!allowedSet.has('approve_completion')) {
      throw new Error('jev_decision_approve_completion_not_allowed');
    }
    assertAllowedKeys(candidate, ['action', 'summary']);
    return {
      action: 'approve_completion',
      summary: nonEmptyStr(candidate.summary, 'summary'),
    };
  }

  if (action === 'continue_session') {
    if (!allowedSet.has('continue_session')) {
      throw new Error('jev_decision_action_not_allowed:continue_session');
    }
    assertAllowedKeys(candidate, ['action', 'directive', 'note']);
    const note = parseOptionalNote(candidate.note);
    return {
      action: 'continue_session',
      directive: nonEmptyStr(candidate.directive, 'directive'),
      ...(note ? { note } : {}),
    };
  }

  if (action === 'new_session') {
    if (!allowedSet.has('new_session')) {
      throw new Error('jev_decision_action_not_allowed:new_session');
    }
    assertAllowedKeys(candidate, ['action', 'workspace', 'directive', 'note']);
    const workspace = candidate.workspace;
    if (workspace !== 'keep' && workspace !== 'restore_checkpoint') {
      throw new Error('jev_decision_invalid_workspace');
    }
    const note = parseOptionalNote(candidate.note);
    return {
      action: 'new_session',
      workspace,
      directive: nonEmptyStr(candidate.directive, 'directive'),
      ...(note ? { note } : {}),
    };
  }

  if (action === 'investigate') {
    if (!allowedSet.has('investigate')) {
      throw new Error('jev_decision_action_not_allowed:investigate');
    }
    assertAllowedKeys(candidate, ['action', 'directive']);
    return {
      action: 'investigate',
      directive: nonEmptyStr(candidate.directive, 'directive'),
    };
  }

  if (action === 'begin_execution') {
    if (!allowedSet.has('begin_execution')) {
      throw new Error('jev_decision_action_not_allowed:begin_execution');
    }
    assertAllowedKeys(candidate, ['action', 'contract']);
    if (!isRecord(candidate.contract)) {
      throw new Error('jev_decision_invalid_contract');
    }
    return {
      action: 'begin_execution',
      contract: candidate.contract as unknown as TaskContractInput,
    };
  }

  if (action === 'consult_advisor') {
    if (!allowedSet.has('consult_advisor')) {
      throw new Error('jev_decision_action_not_allowed:consult_advisor');
    }
    assertAllowedKeys(candidate, ['action', 'question']);
    return {
      action: 'consult_advisor',
      question: nonEmptyStr(candidate.question, 'question'),
    };
  }

  if (action === 'ask_user') {
    if (!allowedSet.has('ask_user')) {
      throw new Error('jev_decision_action_not_allowed:ask_user');
    }
    assertAllowedKeys(candidate, ['action', 'question']);
    return {
      action: 'ask_user',
      question: nonEmptyStr(candidate.question, 'question'),
    };
  }

  if (action === 'pause_blocked') {
    if (!allowedSet.has('pause_blocked')) {
      throw new Error('jev_decision_action_not_allowed:pause_blocked');
    }
    assertAllowedKeys(candidate, ['action', 'reason']);
    return {
      action: 'pause_blocked',
      reason: nonEmptyStr(candidate.reason, 'reason'),
    };
  }

  throw new Error(`jev_decision_unknown_action:${String(action)}`);
}

export class CodexJevJudge implements JevJudge {
  private readonly runner: ReadOnlyStructuredRunner;
  private readonly timeoutMs: number | undefined;

  constructor(options: { runner: ReadOnlyStructuredRunner; timeoutMs?: number }) {
    this.runner = options.runner;
    this.timeoutMs = options.timeoutMs;
  }

  async judge(input: JevJudgeInput): Promise<JevDecision> {
    const executionPhase = resolveContextExecutionPhase(input.context);
    const allowedActions = getAllowedJevActions({
      executionPhase,
      trigger: input.context.trigger ?? null,
      allowAdvisorEscalation: input.context.allowAdvisorEscalation === true,
    });
    const prompt = renderRunContext({ ...input.context, target: 'jev' } as RunContext);
    input.onPromptRendered?.(prompt);
    const outcome = await this.runner.runStructuredReadOnlyTurn({
      runId: input.runId,
      cwd: input.worktreePath,
      prompt,
      outputSchema: buildJevDecisionSchema(allowedActions),
      developerInstructions: [
        'You are the Jev judgment module of Moonshot Relay v2 running in read-only mode.',
        'Inspect the intact worktree and observed facts, then return a single minimal action decision.',
        'Never fabricate ungrounded checkpoint restores.',
      ].join(' '),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    input.onUsage?.(outcome.usage ?? null);

    if (!outcome.ok || !outcome.rawText) {
      const errDetail = outcome.error
        ? `${outcome.error.code}: ${outcome.error.message}`
        : `status=${outcome.status}, settled=${outcome.turnSettled}`;
      throw new Error(`jev_judge_call_failed:${errDetail}`);
    }

    return parseJevDecision(outcome.rawText, { allowedActions });
  }
}

export class CodexInvestigationRunner implements InvestigationRunner {
  private readonly runner: ReadOnlyStructuredRunner;
  private readonly timeoutMs: number | undefined;

  constructor(options: { runner: ReadOnlyStructuredRunner; timeoutMs?: number }) {
    this.runner = options.runner;
    this.timeoutMs = options.timeoutMs;
  }

  async investigate(input: InvestigationInput): Promise<InvestigationOutcome> {
    input.onPromptRendered?.(input.prompt);
    const outcome = await this.runner.runStructuredReadOnlyTurn({
      runId: input.runId,
      cwd: input.worktreePath,
      prompt: input.prompt,
      outputSchema: INVESTIGATION_REPORT_JSON_SCHEMA,
      developerInstructions: [
        'You are running a read-only investigation for Moonshot Relay v2.',
        'Inspect the worktree and report observed facts and concrete file paths in JSON { "report": "..." }.',
        'Do not modify files.',
      ].join(' '),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (!outcome.ok || !outcome.rawText) {
      const errDetail = outcome.error
        ? `${outcome.error.code}: ${outcome.error.message}`
        : `status=${outcome.status}, settled=${outcome.turnSettled}`;
      return {
        ok: false,
        report: null,
        rawText: outcome.rawText,
        errorMessage: errDetail,
        turnSettled: outcome.turnSettled,
        usage: outcome.usage ?? null,
      };
    }

    try {
      const report = parseInvestigationReport(outcome.rawText);
      return {
        ok: true,
        report,
        rawText: outcome.rawText,
        errorMessage: null,
        turnSettled: outcome.turnSettled,
        usage: outcome.usage ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        report: null,
        rawText: outcome.rawText,
        errorMessage: error instanceof Error ? error.message : String(error),
        turnSettled: outcome.turnSettled,
        usage: outcome.usage ?? null,
      };
    }
  }
}
