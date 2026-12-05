export type WorkerSignalStatus = 'continue' | 'ready' | 'question';

export interface WorkerSignal {
  status: WorkerSignalStatus;
  summary: string;
}

export interface WorkerUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  contextTokens: number | null;
}

export interface WorkerExecutionError {
  code: string;
  message: string;
  retriable?: boolean;
}

export type WorkerTurnStatus = 'completed' | 'failed' | 'interrupted' | 'unknown';
export type WorkerSignalParseStatus = 'valid' | 'missing' | 'invalid';

/**
 * Host-observed execution facts separated from the worker's action-minimal signal.
 * Git mutations are forbidden whenever `turnSettled !== true`.
 */
export interface WorkerTurnOutcome {
  runId: string;
  threadId: string | null;
  turnId: string | null;
  status: WorkerTurnStatus;
  turnSettled: boolean;
  usage: WorkerUsage | null;
  executionError: WorkerExecutionError | null;
  signalStatus: WorkerSignalParseStatus;
  signal: WorkerSignal | null;
  rawMessage: string | null;
}

export interface WorkerTurnRequest {
  runId: string;
  cwd: string;
  prompt: string;
  developerInstructions?: string;
  model?: string;
  effort?: string;
  resumeThreadId?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WorkerAdapter {
  runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome>;
  archiveThread?(threadId: string, cwd: string): Promise<void>;
  close?(): Promise<boolean>;
}

export interface WorkerSignalParseResult {
  signalStatus: WorkerSignalParseStatus;
  signal: WorkerSignal | null;
  parseError?: string;
}

export const WORKER_SIGNAL_STATUSES: readonly WorkerSignalStatus[] = Object.freeze([
  'continue',
  'ready',
  'question',
]);

export const WORKER_SIGNAL_JSON_SCHEMA: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary'],
  properties: {
    status: {
      type: 'string',
      enum: ['continue', 'ready', 'question'],
    },
    summary: {
      type: 'string',
    },
  },
});

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const isWorkerSignalStatus = (value: unknown): value is WorkerSignalStatus => (
  typeof value === 'string' && WORKER_SIGNAL_STATUSES.includes(value as WorkerSignalStatus)
);

const extractJsonCandidate = (rawText: string): string => {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && typeof fenced[1] === 'string') {
    return fenced[1].trim();
  }
  return trimmed;
};

export function parseWorkerSignal(rawText: string | null | undefined): WorkerSignalParseResult {
  if (rawText === null || rawText === undefined || rawText.trim().length === 0) {
    return {
      signalStatus: 'missing',
      signal: null,
      parseError: 'worker_signal_missing',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonCandidate(rawText));
  } catch (error) {
    return {
      signalStatus: 'invalid',
      signal: null,
      parseError: error instanceof Error ? error.message : 'worker_signal_invalid_json',
    };
  }

  if (!isRecord(parsed)) {
    return {
      signalStatus: 'invalid',
      signal: null,
      parseError: 'worker_signal_must_be_object',
    };
  }

  if (!isWorkerSignalStatus(parsed.status) || typeof parsed.summary !== 'string') {
    return {
      signalStatus: 'invalid',
      signal: null,
      parseError: 'worker_signal_schema_mismatch',
    };
  }

  const summary = parsed.summary.trim();
  if (!summary) {
    return {
      signalStatus: 'invalid',
      signal: null,
      parseError: 'worker_signal_summary_empty',
    };
  }

  return {
    signalStatus: 'valid',
    signal: {
      status: parsed.status,
      summary,
    },
  };
}
