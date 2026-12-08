import {
  parseWorkerSignal,
  WORKER_SIGNAL_JSON_SCHEMA,
  type WorkerAdapter,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
  type WorkerUsage,
} from '../contracts/worker-contract.js';
import {
  asNonEmptyString,
  asRecord,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  mergeWorkerUsage,
  normalizeErrorCode,
  runNdjsonCliTurn,
  toNonNegInt,
  type NdjsonCliTurnState,
  type RecordValue,
} from './adapter-runtime.js';
import type {
  ReadOnlyStructuredRunner,
  SpawnAppServerFn,
  StructuredReadOnlyTurnOutcome,
  StructuredReadOnlyTurnRequest,
} from './codex-adapter.js';

export interface ClaudeWorkerAdapterOptions {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  shutdownGraceMs?: number;
  spawnProcess?: SpawnAppServerFn;
}

const parseClaudeUsage = (rawUsage: RecordValue | null): WorkerUsage | null => {
  if (!rawUsage) return null;
  const inputTokens = toNonNegInt(rawUsage.input_tokens);
  const cachedInputTokens = toNonNegInt(rawUsage.cache_read_input_tokens);
  const outputTokens = toNonNegInt(rawUsage.output_tokens);
  const cacheCreation = toNonNegInt(rawUsage.cache_creation_input_tokens) ?? 0;
  const contextTokens = inputTokens !== null
    ? inputTokens + (cachedInputTokens ?? 0) + cacheCreation
    : null;
  return { inputTokens, cachedInputTokens, outputTokens, contextTokens };
};

const handleClaudeEvent = (event: RecordValue, state: NdjsonCliTurnState): void => {
  const sid = asNonEmptyString(event.session_id);
  if (sid) state.sessionId = sid;

  const eventType = asNonEmptyString(event.type);
  if (eventType === 'assistant') {
    const msg = asRecord(event.message);
    state.usage = mergeWorkerUsage(state.usage, parseClaudeUsage(asRecord(msg?.usage)));
    return;
  }

  if (eventType === 'result') {
    state.resultReceived = true;
    const resUsage = parseClaudeUsage(asRecord(event.usage));
    if (resUsage) {
      state.usage = mergeWorkerUsage(state.usage, {
        ...resUsage,
        contextTokens: state.usage?.contextTokens ?? resUsage.contextTokens,
      });
    }

    const structured = asRecord(event.structured_output);
    if (structured) {
      state.finalMessageText = JSON.stringify(structured);
    } else if (typeof event.result === 'string' && event.result.trim().length > 0) {
      state.finalMessageText = event.result.trim();
    }

    const isError = event.is_error === true;
    const subtype = asNonEmptyString(event.subtype);
    if (isError || (subtype !== null && subtype !== 'success')) {
      state.resultStatus = 'failed';
      const errorsArr = Array.isArray(event.errors) ? event.errors : [];
      const firstErr = errorsArr.find((e): e is string => typeof e === 'string' && e.trim().length > 0);
      state.executionError = state.executionError ?? {
        code: normalizeErrorCode(subtype, 'claude_turn_failed'),
        message: firstErr ?? asNonEmptyString(event.result) ?? 'Claude turn completed with error',
      };
    } else {
      state.resultStatus = 'completed';
    }
  }
};

export class ClaudeWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: ClaudeWorkerAdapterOptions;

  constructor(options: ClaudeWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeClaudeTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: WORKER_SIGNAL_JSON_SCHEMA,
      readOnly: false,
      resumeSessionId: request.resumeThreadId ?? null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    const parsedSignal = parseWorkerSignal(raw.finalMessageText);
    return {
      runId: request.runId,
      threadId: raw.sessionId,
      turnId: null,
      status: raw.status,
      turnSettled: raw.turnSettled,
      usage: raw.usage,
      executionError: raw.executionError,
      signalStatus: parsedSignal.signalStatus,
      signal: parsedSignal.signal,
      rawMessage: raw.finalMessageText,
    };
  }

  async runStructuredReadOnlyTurn(
    request: StructuredReadOnlyTurnRequest,
  ): Promise<StructuredReadOnlyTurnOutcome> {
    const raw = await this.executeClaudeTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: request.outputSchema,
      readOnly: true,
      resumeSessionId: null,
      ...(request.developerInstructions !== undefined
        ? { developerInstructions: request.developerInstructions }
        : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });

    return {
      ok: raw.turnSettled && raw.status === 'completed' && raw.executionError === null && raw.finalMessageText !== null,
      turnSettled: raw.turnSettled,
      status: raw.status,
      rawText: raw.finalMessageText,
      error: raw.executionError,
      usage: raw.usage,
    };
  }

  private async executeClaudeTurn(input: {
    cwd: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    readOnly: boolean;
    resumeSessionId: string | null;
    developerInstructions?: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const effort = asNonEmptyString(input.effort) ?? asNonEmptyString(this.options.effort);
    const args: string[] = [
      ...(this.options.args ?? []),
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--json-schema', JSON.stringify(input.outputSchema),
    ];

    if (input.readOnly) {
      args.push(
        '--permission-mode', 'plan',
        '--disallowedTools', 'Edit,Write,NotebookEdit,Bash',
        '--no-session-persistence',
      );
    } else {
      args.push('--permission-mode', 'bypassPermissions');
      const resumeId = asNonEmptyString(input.resumeSessionId);
      if (resumeId) args.push('--resume', resumeId);
    }

    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (input.developerInstructions && input.developerInstructions.trim()) {
      args.push('--append-system-prompt', input.developerInstructions.trim());
    }

    return runNdjsonCliTurn({
      agentPrefix: 'claude',
      agentLabel: 'Claude',
      executable: this.options.executable ?? 'claude',
      args,
      cwd: input.cwd,
      env: { ...process.env, ...(this.options.env ?? {}) },
      stdinText: input.prompt,
      initialSessionId: input.resumeSessionId,
      idleTimeoutMs: input.timeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      shutdownGraceMs: this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      onEvent: handleClaudeEvent,
    });
  }
}
