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

const READ_ONLY_AGY_SETTINGS = Object.freeze({
  toolPermission: 'always-proceed',
  permissions: {
    deny: [
      'write_file(*)',
      'command(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ],
  },
});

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

const formatDeniedActions = (rawDenied: unknown): string | null => {
  if (!Array.isArray(rawDenied) || rawDenied.length === 0) return null;
  const labels: string[] = [];
  for (const entry of rawDenied) {
    const strEntry = asNonEmptyString(entry);
    if (strEntry) {
      labels.push(strEntry);
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const action = asNonEmptyString(rec.action);
    const displayName = asNonEmptyString(rec.display_name);
    const toolName = asNonEmptyString(rec.tool_name);
    const reason = asNonEmptyString(rec.reason);
    const base = action && displayName
      ? `${action} (${displayName})`
      : action ?? displayName ?? toolName ?? 'unknown_action';
    labels.push(reason ? `${base}: ${reason}` : base);
  }
  return labels.length > 0 ? labels.join(', ') : 'unknown_action';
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
    const deniedSummary = formatDeniedActions(res?.denied_actions);
    const rawStatus = asNonEmptyString(res?.status)?.toUpperCase();
    const resError = asNonEmptyString(res?.error);
    const blockedByHeadlessDenied = deniedSummary !== null && !structured;

    if (structured) {
      state.finalMessageText = JSON.stringify(structured);
    } else if (!blockedByHeadlessDenied && typeof res?.response === 'string' && res.response.trim().length > 0) {
      state.finalMessageText = res.response.trim();
    }

    if (rawStatus === 'SUCCESS' && resError === null && !blockedByHeadlessDenied) {
      state.resultStatus = 'completed';
    } else {
      state.resultStatus = 'failed';
      state.executionError = state.executionError ?? (
        blockedByHeadlessDenied && resError === null
          ? {
              code: 'agy_permission_denied',
              message: `Agy headless mode denied required action(s): ${deniedSummary}`,
            }
          : {
              code: normalizeErrorCode(asNonEmptyString(res?.finished_reason), 'agy_turn_failed'),
              message: resError ?? asNonEmptyString(res?.response) ?? 'Agy turn failed',
            }
      );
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
      '--json-schema', JSON.stringify(input.outputSchema),
    ];

    if (input.readOnly) {
      // Do not pass --disable-slash-commands here because `agy --mode plan` relies on
      // system `/plan` expansion and warns/no-ops when slash commands are disabled.
      // Pair `--mode plan` with session-scoped `--settings` so runtime deny rules block
      // file writes/commands without triggering interactive headless permission prompts.
      args.push(
        '--mode', 'plan',
        '--settings', JSON.stringify(READ_ONLY_AGY_SETTINGS),
      );
    } else {
      args.push(
        '--disable-slash-commands',
        '--mode', 'auto',
        '--dangerously-skip-permissions',
      );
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
