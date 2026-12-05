import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  WorkerExecutionError,
  WorkerTurnStatus,
  WorkerUsage,
} from '../contracts/worker-contract.js';
import type { SpawnAppServerFn } from './codex-adapter.js';

export type RecordValue = Record<string, unknown>;

export const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

const NON_ERROR_REASON_CODES = new Set(['success', 'completed', 'ok']);

export const asRecord = (value: unknown): RecordValue | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue
    : null
);

export const asNonEmptyString = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

export const toNonNegInt = (val: unknown): number | null => (
  typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null
);

export const normalizeErrorCode = (raw: string | null | undefined, fallback: string): string => {
  const trimmed = asNonEmptyString(raw);
  if (!trimmed || NON_ERROR_REASON_CODES.has(trimmed.toLowerCase())) {
    return fallback;
  }
  return trimmed;
};

export const mergeWorkerUsage = (
  prev: WorkerUsage | null,
  next: WorkerUsage | null,
): WorkerUsage | null => {
  if (!next) return prev;
  const nextContext = next.contextTokens !== null && next.contextTokens > 0
    ? next.contextTokens
    : (prev?.contextTokens ?? next.contextTokens);
  return {
    inputTokens: next.inputTokens ?? prev?.inputTokens ?? null,
    cachedInputTokens: next.cachedInputTokens ?? prev?.cachedInputTokens ?? null,
    outputTokens: next.outputTokens ?? prev?.outputTokens ?? null,
    contextTokens: nextContext,
  };
};

export const waitWithTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

export interface IdleWatchdog {
  readonly promise: Promise<{ kind: 'idle_timeout' }>;
  reset(): void;
  clear(): void;
}

export const createIdleWatchdog = (
  idleTimeoutMs: number,
  isActive: () => boolean,
): IdleWatchdog => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveTimeout: (() => void) | null = null;

  const promise = new Promise<{ kind: 'idle_timeout' }>((resolve) => {
    resolveTimeout = () => resolve({ kind: 'idle_timeout' });
  });

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reset = (): void => {
    if (!resolveTimeout || !isActive()) return;
    clear();
    timer = setTimeout(() => {
      timer = null;
      resolveTimeout?.();
    }, idleTimeoutMs);
  };

  return { promise, reset, clear };
};

export const createNdjsonLineParser = (onObject: (parsed: RecordValue) => void): ((chunk: string) => void) => {
  let buffer = '';
  return (chunk: string): void => {
    buffer += chunk;
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        try {
          const parsed = asRecord(JSON.parse(line));
          if (parsed) onObject(parsed);
        } catch {
          // Ignore non-JSON stdout noise
        }
      }
      newlineIdx = buffer.indexOf('\n');
    }
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      buffer = '';
    }
  };
};

export const stopProcessGracefully = async (
  child: ChildProcessWithoutNullStreams,
  closedPromise: Promise<void>,
  isClosed: () => boolean,
  shutdownGraceMs: number,
): Promise<boolean> => {
  if (isClosed()) return true;
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore
  }
  const afterTerm = await waitWithTimeout(closedPromise, Math.max(200, Math.floor(shutdownGraceMs / 2)));
  if (afterTerm !== null || isClosed()) return true;
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore
  }
  const afterKill = await waitWithTimeout(closedPromise, Math.max(200, Math.ceil(shutdownGraceMs / 2)));
  return afterKill !== null || isClosed();
};

export interface NdjsonCliTurnState {
  sessionId: string | null;
  usage: WorkerUsage | null;
  finalMessageText: string | null;
  executionError: WorkerExecutionError | null;
  resultReceived: boolean;
  resultStatus: WorkerTurnStatus;
}

export interface RunNdjsonCliTurnInput {
  agentPrefix: string;
  agentLabel: string;
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string | null;
  initialSessionId: string | null;
  idleTimeoutMs: number;
  shutdownGraceMs: number;
  signal?: AbortSignal;
  spawnProcess?: SpawnAppServerFn;
  onEvent: (event: RecordValue, state: NdjsonCliTurnState) => void;
}

export interface NdjsonCliTurnResult {
  sessionId: string | null;
  status: WorkerTurnStatus;
  turnSettled: boolean;
  usage: WorkerUsage | null;
  executionError: WorkerExecutionError | null;
  finalMessageText: string | null;
}

export async function runNdjsonCliTurn(input: RunNdjsonCliTurnInput): Promise<NdjsonCliTurnResult> {
  if (input.signal?.aborted) {
    return {
      sessionId: input.initialSessionId,
      status: 'interrupted',
      turnSettled: true,
      usage: null,
      executionError: {
        code: `${input.agentPrefix}_turn_aborted`,
        message: `${input.agentLabel} turn aborted before start`,
      },
      finalMessageText: null,
    };
  }

  const spawner: SpawnAppServerFn = input.spawnProcess
    ?? ((cmd, cmdArgs, opts) => spawn(cmd, [...cmdArgs], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: opts.windowsHide,
    }));

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawner(input.executable, input.args, {
      cwd: input.cwd,
      env: input.env,
      windowsHide: true,
    });
  } catch (error) {
    return {
      sessionId: input.initialSessionId,
      status: 'failed',
      turnSettled: true,
      usage: null,
      executionError: {
        code: `${input.agentPrefix}_spawn_error`,
        message: error instanceof Error ? error.message : String(error),
      },
      finalMessageText: null,
    };
  }

  let childClosed = false;
  let exitCode: number | null = null;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const state: NdjsonCliTurnState = {
    sessionId: input.initialSessionId,
    usage: null,
    finalMessageText: null,
    executionError: null,
    resultReceived: false,
    resultStatus: 'unknown',
  };
  let stderrText = '';

  const watchdog = createIdleWatchdog(input.idleTimeoutMs, () => !childClosed);
  const parseChunk = createNdjsonLineParser((parsed) => {
    watchdog.reset();
    input.onEvent(parsed, state);
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', parseChunk);

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderrText.length < MAX_STDERR_BYTES) {
      stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length);
    }
  });

  child.on('error', (err) => {
    state.executionError = state.executionError ?? {
      code: `${input.agentPrefix}_spawn_error`,
      message: err.message,
    };
  });

  child.on('close', (code) => {
    childClosed = true;
    exitCode = code;
    resolveClosed();
  });

  try {
    if (typeof input.stdinText === 'string') {
      child.stdin.end(input.stdinText);
    } else {
      child.stdin.end();
    }
  } catch {
    // Ignore if already closed
  }

  watchdog.reset();

  const abortPromise = input.signal
    ? new Promise<{ kind: 'abort' }>((resolve) => {
        if (input.signal!.aborted) {
          resolve({ kind: 'abort' });
          return;
        }
        input.signal!.addEventListener('abort', () => resolve({ kind: 'abort' }), { once: true });
      })
    : null;

  let finalStatus: WorkerTurnStatus = 'unknown';
  try {
    const raceResult = await Promise.race<
      | { kind: 'closed' }
      | { kind: 'idle_timeout' }
      | { kind: 'abort' }
    >([
      closedPromise.then(() => ({ kind: 'closed' as const })),
      watchdog.promise,
      ...(abortPromise ? [abortPromise] : []),
    ]);
    watchdog.clear();

    if (raceResult.kind === 'idle_timeout' || raceResult.kind === 'abort') {
      state.executionError = state.executionError ?? {
        code: raceResult.kind === 'idle_timeout'
          ? `${input.agentPrefix}_turn_idle_timeout`
          : `${input.agentPrefix}_turn_aborted`,
        message: raceResult.kind === 'idle_timeout'
          ? `${input.agentLabel} turn had no activity for ${input.idleTimeoutMs}ms`
          : `${input.agentLabel} turn aborted by Host signal`,
      };
      finalStatus = 'interrupted';
    } else if (state.resultReceived) {
      finalStatus = state.resultStatus;
    } else {
      finalStatus = 'failed';
      state.executionError = state.executionError ?? {
        code: `${input.agentPrefix}_process_failed`,
        message: stderrText.trim() || `${input.agentLabel} exited with code ${exitCode ?? 'null'} without result event`,
      };
    }
  } finally {
    watchdog.clear();
  }

  const settled = await stopProcessGracefully(child, closedPromise, () => childClosed, input.shutdownGraceMs);
  if (!settled) {
    return {
      sessionId: state.sessionId,
      status: 'unknown',
      turnSettled: false,
      usage: state.usage,
      executionError: {
        code: `${input.agentPrefix}_turn_settlement_unconfirmed`,
        message: `Owned ${input.agentLabel} process did not confirm close after interrupt`,
      },
      finalMessageText: state.finalMessageText,
    };
  }

  return {
    sessionId: state.sessionId,
    status: finalStatus,
    turnSettled: true,
    usage: state.usage,
    executionError: state.executionError,
    finalMessageText: state.finalMessageText,
  };
}
