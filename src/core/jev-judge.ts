import type { ReadOnlyStructuredRunner } from '../adapters/codex-adapter.js';
import type { ConditionalNote } from '../contracts/policy.js';
import { renderRunContext, type RunContext } from './run-context.js';

export type JevDecision =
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
}

export interface JevJudge {
  judge(input: JevJudgeInput): Promise<JevDecision>;
}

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

/**
 * Root-object JSON Schema wrapping the discriminated union `JevDecision`
 * so structured-output APIs that require a top-level `type: "object"` accept it
 * while still enforcing action-minimal branches.
 */
export const JEV_DECISION_JSON_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: {
    decision: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'directive', 'note'],
          properties: {
            action: { type: 'string', enum: ['continue_session'] },
            directive: { type: 'string' },
            note: CONDITIONAL_NOTE_SCHEMA,
          },
        },
        {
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
        {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'question'],
          properties: {
            action: { type: 'string', enum: ['ask_user'] },
            question: { type: 'string' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'reason'],
          properties: {
            action: { type: 'string', enum: ['pause_blocked'] },
            reason: { type: 'string' },
          },
        },
      ],
    },
  },
});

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

export function parseJevDecision(rawText: string): JevDecision {
  const parsed: unknown = JSON.parse(extractJsonCandidate(rawText));
  if (!isRecord(parsed)) {
    throw new Error('jev_decision_must_be_object');
  }

  const candidate = 'decision' in parsed ? parsed.decision : parsed;
  if (!isRecord(candidate)) {
    throw new Error('jev_decision_payload_must_be_object');
  }

  const action = candidate.action;
  if (action === 'continue_session') {
    assertAllowedKeys(candidate, ['action', 'directive', 'note']);
    const note = parseOptionalNote(candidate.note);
    return {
      action: 'continue_session',
      directive: nonEmptyStr(candidate.directive, 'directive'),
      ...(note ? { note } : {}),
    };
  }

  if (action === 'new_session') {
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

  if (action === 'ask_user') {
    assertAllowedKeys(candidate, ['action', 'question']);
    return {
      action: 'ask_user',
      question: nonEmptyStr(candidate.question, 'question'),
    };
  }

  if (action === 'pause_blocked') {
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
    const prompt = renderRunContext({ ...input.context, target: 'jev' });
    const outcome = await this.runner.runStructuredReadOnlyTurn({
      runId: input.runId,
      cwd: input.worktreePath,
      prompt,
      outputSchema: JEV_DECISION_JSON_SCHEMA,
      developerInstructions: [
        'You are the Jev judgment module of Moonshot Relay v2 running in read-only mode.',
        'Inspect the intact worktree and observed facts, then return a single minimal action decision.',
        'Never fabricate ungrounded checkpoint restores.',
        'If execution failed due to external account quota, usage limit, or rate-limit exhaustion (e.g. usageLimitExceeded), return pause_blocked instead of retrying.',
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
      throw new Error(`jev_judge_call_failed:${errDetail}`);
    }

    return parseJevDecision(outcome.rawText);
  }
}
