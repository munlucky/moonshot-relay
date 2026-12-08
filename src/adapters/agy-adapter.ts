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

export interface AgyWorkerAdapterOptions {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  shutdownGraceMs?: number;
  spawnProcess?: SpawnAppServerFn;
}

const parseAgyUsage = (rawUsage: RecordValue | null): WorkerUsage | null => {
  if (!rawUsage) return null;
  const inputTokens = toNonNegInt(rawUsage.input_tokens);
  const cachedInputTokens = toNonNegInt(rawUsage.cache_read_tokens);
  const outputTokens = toNonNegInt(rawUsage.output_tokens);
  const totalTokens = toNonNegInt(rawUsage.total_tokens);
  const contextTokens = inputTokens !== null
    ? inputTokens + (cachedInputTokens ?? 0)
    : totalTokens;
  return { inputTokens, cachedInputTokens, outputTokens, contextTokens };
};

const handleAgyEvent = (event: RecordValue, state: NdjsonCliTurnState): void => {
  const topCid = asNonEmptyString(event.conversation_id);
  if (topCid) state.sessionId = topCid;

  const eventKind = asNonEmptyString(event.event);
  if (eventKind === 'step_update') {
    const step = asRecord(event.step_update);
    const stepCid = asNonEmptyString(step?.conversation_id);
    if (stepCid) state.sessionId = stepCid;
    state.usage = mergeWorkerUsage(state.usage, parseAgyUsage(asRecord(step?.usage)));
    return;
  }

  if (eventKind === 'result') {
    state.resultReceived = true;
    const res = asRecord(event.result);
    const resCid = asNonEmptyString(res?.conversation_id);
    if (resCid) state.sessionId = resCid;

    const resUsage = parseAgyUsage(asRecord(res?.usage));
    if (resUsage) {
      state.usage = mergeWorkerUsage(state.usage, {
        ...resUsage,
        contextTokens: state.usage?.contextTokens ?? resUsage.contextTokens,
      });
    }

    const structured = asRecord(res?.structured_output);
    if (structured) {
      state.finalMessageText = JSON.stringify(structured);
    } else if (typeof res?.response === 'string' && res.response.trim().length > 0) {
      state.finalMessageText = res.response.trim();
    }

    const rawStatus = asNonEmptyString(res?.status)?.toUpperCase();
    const resError = asNonEmptyString(res?.error);
    if (rawStatus === 'SUCCESS' && resError === null) {
      state.resultStatus = 'completed';
    } else {
      state.resultStatus = 'failed';
      state.executionError = state.executionError ?? {
        code: normalizeErrorCode(asNonEmptyString(res?.finished_reason), 'agy_turn_failed'),
        message: resError ?? asNonEmptyString(res?.response) ?? 'Agy turn failed',
      };
    }
  }
};

export class AgyWorkerAdapter implements WorkerAdapter, ReadOnlyStructuredRunner {
  private readonly options: AgyWorkerAdapterOptions;

  constructor(options: AgyWorkerAdapterOptions = {}) {
    this.options = options;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    const raw = await this.executeAgyTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: WORKER_SIGNAL_JSON_SCHEMA,
      readOnly: false,
      resumeConversationId: request.resumeThreadId ?? null,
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
    const raw = await this.executeAgyTurn({
      cwd: request.cwd,
      prompt: request.prompt,
      outputSchema: request.outputSchema,
      readOnly: true,
      resumeConversationId: null,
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

  private async executeAgyTurn(input: {
    cwd: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    readOnly: boolean;
    resumeConversationId: string | null;
    developerInstructions?: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    const model = asNonEmptyString(input.model) ?? asNonEmptyString(this.options.model);
    const effort = asNonEmptyString(input.effort) ?? asNonEmptyString(this.options.effort);
    const fullPrompt = input.developerInstructions && input.developerInstructions.trim()
      ? `[System Instructions]\n${input.developerInstructions.trim()}\n\n${input.prompt}`
      : input.prompt;

    const args: string[] = [
      ...(this.options.args ?? []),
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--json-schema', JSON.stringify(input.outputSchema),
    ];

    if (input.readOnly) {
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
      const resumeId = asNonEmptyString(input.resumeConversationId);
      if (resumeId) args.push('--conversation', resumeId);
    }

    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push('--print', fullPrompt);

    return runNdjsonCliTurn({
      agentPrefix: 'agy',
      agentLabel: 'Agy',
      executable: this.options.executable ?? 'agy',
      args,
      cwd: input.cwd,
      env: { ...process.env, ...(this.options.env ?? {}) },
      initialSessionId: input.resumeConversationId,
      idleTimeoutMs: input.timeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      shutdownGraceMs: this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      onEvent: handleAgyEvent,
    });
  }
}
