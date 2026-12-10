export interface ConditionalNote {
  approach: string;
  condition: string;
  revisitIf: string;
}

export interface VerificationCheckSummary {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  durationMs?: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  stdoutLogPath?: string | null;
  stderrLogPath?: string | null;
  stdoutFileTruncated?: boolean;
  stderrFileTruncated?: boolean;
  logPersistError?: string | null;
}

export interface BudgetPolicy {
  maxTotalModelCalls: number;
}

export interface RetryPolicy {
  shouldRetryJudgeCall(input: {
    failedAttempts: number;
    errorMessage: string;
  }): boolean;
}

export type SliceTransitionMode = 'ask_jev' | 'continue_directly';

export interface SessionTransitionPolicy {
  selectSliceTransitionMode(input: {
    completedSliceId: string;
    nextSliceId: string;
    independentBoundary: boolean;
    contextTokens: number | null;
  }): SliceTransitionMode;
}

export function createDefaultBudgetPolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    maxTotalModelCalls: overrides.maxTotalModelCalls ?? 40,
  };
}

export function createDefaultRetryPolicy(maxRetries = 0): RetryPolicy {
  const limit = Math.max(0, Math.floor(maxRetries));
  return {
    shouldRetryJudgeCall({ failedAttempts }) {
      return failedAttempts <= limit;
    },
  };
}

/**
 * Default replaceable policy: at every slice completion boundary, pass observed
 * `contextTokens` and `independentBoundary` facts to Jev so Jev selects
 * `continue_session` vs `new_session`.
 */
export function createDefaultSessionTransitionPolicy(): SessionTransitionPolicy {
  return {
    selectSliceTransitionMode() {
      return 'ask_jev';
    },
  };
}
