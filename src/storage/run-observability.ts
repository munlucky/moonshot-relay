import type {
  AttemptRecord,
  DecisionCallRecord,
  RunInvocationRecord,
  RunSnapshot,
  VerificationRecord,
} from './run-store.js';

export interface MetricAggregate {
  sum: number | null;
  reportedCalls: number;
  missingCalls: number;
}

export interface RoleUsageSummary {
  calls: number;
  usageReportedCalls: number;
  usageMissingCalls: number;
  inputTokens: MetricAggregate;
  cachedInputTokens: MetricAggregate;
  outputTokens: MetricAggregate;
  deliveredPromptChars: MetricAggregate;
  contractChars: MetricAggregate;
}

export interface RunUsageByRole {
  worker: RoleUsageSummary;
  jev: RoleUsageSummary;
  investigation: RoleUsageSummary;
  advisor: RoleUsageSummary;
  preservedChangesAttempts: number;
  legacyUnclassifiedAttempts: number;
  unattributedModelCalls: number | null;
  unattributedModelCallsMax: number;
}

export interface InvocationHistoryEntry {
  invocationId: string;
  kind: 'run' | 'resume';
  startedAt: string;
  endedAt: string | null;
  endRecorded: boolean;
  durationMs: number | null;
  windowCallsUsed: number | null;
  windowMaxCalls: number | null;
  endPhase: string | null;
  endStatus: string | null;
  haltReason: string | null;
  observedError: string | null;
  modelBlockedReason: string | null;
  settled: boolean | null;
}

export interface RunInvocationsSummary {
  total: number;
  resumeCount: number;
  unterminatedCount: number;
  totalMeasuredDurationMs: number | null;
  hasIncompleteDuration: boolean;
  history: InvocationHistoryEntry[];
  lastStop: InvocationHistoryEntry | null;
}

export type TimelineTimestampKind = 'started' | 'completed' | 'recorded';

export interface RunTimelineEvent {
  timestamp: string;
  timestampKind: TimelineTimestampKind;
  tieOrder: number;
  eventType:
    | 'invocation_start'
    | 'preserved_changes'
    | 'attempt'
    | 'verification'
    | 'decision_call'
    | 'invocation_end';
  invocationId: string | null;
  id: string;
  details: Record<string, unknown>;
}

const aggregateMetric = (values: readonly (number | null | undefined)[]): MetricAggregate => {
  let sum = 0;
  let reportedCalls = 0;
  let missingCalls = 0;
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      sum += val;
      reportedCalls += 1;
    } else {
      missingCalls += 1;
    }
  }
  return {
    sum: reportedCalls > 0 ? sum : null,
    reportedCalls,
    missingCalls,
  };
};

const hasAnyUsageMetric = (
  usage: {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    contextTokens: number | null;
  } | null,
): boolean => {
  if (!usage) return false;
  return (
    typeof usage.inputTokens === 'number'
    || typeof usage.cachedInputTokens === 'number'
    || typeof usage.outputTokens === 'number'
    || typeof usage.contextTokens === 'number'
  );
};

const summarizeRoleCalls = (
  items: readonly {
    usage: {
      inputTokens: number | null;
      cachedInputTokens: number | null;
      outputTokens: number | null;
      contextTokens: number | null;
    } | null;
    promptChars: number | null;
    contractChars: number | null;
  }[],
): RoleUsageSummary => {
  const calls = items.length;
  let usageReportedCalls = 0;
  for (const item of items) {
    if (hasAnyUsageMetric(item.usage)) {
      usageReportedCalls += 1;
    }
  }
  return {
    calls,
    usageReportedCalls,
    usageMissingCalls: calls - usageReportedCalls,
    inputTokens: aggregateMetric(items.map((item) => item.usage?.inputTokens ?? null)),
    cachedInputTokens: aggregateMetric(items.map((item) => item.usage?.cachedInputTokens ?? null)),
    outputTokens: aggregateMetric(items.map((item) => item.usage?.outputTokens ?? null)),
    deliveredPromptChars: aggregateMetric(items.map((item) => item.promptChars)),
    contractChars: aggregateMetric(items.map((item) => item.contractChars)),
  };
};

export function summarizeRunUsageByRole(
  snapshot: RunSnapshot,
  decisionCalls: readonly DecisionCallRecord[],
): RunUsageByRole {
  const workerAttempts = snapshot.attempts.filter((a) => a.attemptKind === 'worker_turn');
  const preservedChangesAttempts = snapshot.attempts.filter((a) => a.attemptKind === 'preserved_changes').length;
  const legacyUnclassifiedAttempts = snapshot.attempts.filter((a) => a.attemptKind === 'legacy_unknown').length;

  const jevCalls = decisionCalls.filter((c) => c.role === 'jev');
  const investigationCalls = decisionCalls.filter((c) => c.role === 'investigation');
  const advisorCalls = decisionCalls.filter((c) => c.role === 'advisor');

  const knownAttributedCalls = workerAttempts.length
    + jevCalls.length
    + investigationCalls.length
    + advisorCalls.length;
  const unattributedModelCallsMax = Math.max(0, snapshot.run.totalModelCalls - knownAttributedCalls);

  return {
    worker: summarizeRoleCalls(
      workerAttempts.map((a) => ({
        usage: a.facts.usage,
        promptChars: a.promptChars,
        contractChars: a.contractChars,
      })),
    ),
    jev: summarizeRoleCalls(jevCalls),
    investigation: summarizeRoleCalls(investigationCalls),
    advisor: summarizeRoleCalls(advisorCalls),
    preservedChangesAttempts,
    legacyUnclassifiedAttempts,
    unattributedModelCalls: legacyUnclassifiedAttempts > 0 ? null : unattributedModelCallsMax,
    unattributedModelCallsMax,
  };
}

export function summarizeRunInvocations(
  invocations: readonly RunInvocationRecord[],
): RunInvocationsSummary {
  const history: InvocationHistoryEntry[] = invocations.map((inv) => ({
    invocationId: inv.invocationId,
    kind: inv.kind,
    startedAt: inv.startedAt,
    endedAt: inv.endedAt,
    endRecorded: inv.endedAt !== null,
    durationMs: inv.durationMs,
    windowCallsUsed: inv.windowCallsUsed,
    windowMaxCalls: inv.windowMaxCalls,
    endPhase: inv.endPhase,
    endStatus: inv.endStatus,
    haltReason: inv.haltReason,
    observedError: inv.observedError,
    modelBlockedReason: inv.modelBlockedReason,
    settled: inv.settled,
  }));

  const resumeCount = history.filter((h) => h.kind === 'resume').length;
  const unterminatedCount = history.filter((h) => !h.endRecorded).length;
  let durationSum = 0;
  let measuredCount = 0;
  let hasIncompleteDuration = unterminatedCount > 0;
  for (const entry of history) {
    if (entry.durationMs !== null && Number.isFinite(entry.durationMs)) {
      durationSum += entry.durationMs;
      measuredCount += 1;
    } else {
      hasIncompleteDuration = true;
    }
  }

  return {
    total: history.length,
    resumeCount,
    unterminatedCount,
    totalMeasuredDurationMs: measuredCount > 0 ? durationSum : null,
    hasIncompleteDuration,
    history,
    lastStop: history.length > 0 ? history[history.length - 1]! : null,
  };
}

export function buildRunTimeline(input: {
  attempts: readonly AttemptRecord[];
  verifications: readonly VerificationRecord[];
  decisionCalls: readonly DecisionCallRecord[];
  invocations: readonly RunInvocationRecord[];
}): RunTimelineEvent[] {
  const sortable: { event: RunTimelineEvent; subOrder: number }[] = [];

  input.invocations.forEach((inv, idx) => {
    sortable.push({
      subOrder: idx,
      event: {
        timestamp: inv.startedAt,
        timestampKind: 'started',
        tieOrder: 10,
        eventType: 'invocation_start',
        invocationId: inv.invocationId,
        id: `${inv.invocationId}:start`,
        details: {
          kind: inv.kind,
          windowMaxCalls: inv.windowMaxCalls,
        },
      },
    });
    if (inv.endedAt !== null) {
      sortable.push({
        subOrder: idx,
        event: {
          timestamp: inv.endedAt,
          timestampKind: 'completed',
          tieOrder: 60,
          eventType: 'invocation_end',
          invocationId: inv.invocationId,
          id: `${inv.invocationId}:end`,
          details: {
            kind: inv.kind,
            durationMs: inv.durationMs,
            windowCallsUsed: inv.windowCallsUsed,
            windowMaxCalls: inv.windowMaxCalls,
            endPhase: inv.endPhase,
            endStatus: inv.endStatus,
            haltReason: inv.haltReason,
            observedError: inv.observedError,
            modelBlockedReason: inv.modelBlockedReason,
            settled: inv.settled,
          },
        },
      });
    }
  });

  input.attempts.forEach((attempt, idx) => {
    const isPreserved = attempt.attemptKind === 'preserved_changes';
    const timestamp = isPreserved
      ? (attempt.endedAt ?? attempt.createdAt)
      : (attempt.startedAt ?? attempt.createdAt);
    const timestampKind: TimelineTimestampKind = isPreserved
      ? 'recorded'
      : (attempt.startedAt ? 'started' : 'completed');

    sortable.push({
      subOrder: idx,
      event: {
        timestamp,
        timestampKind,
        tieOrder: isPreserved ? 20 : 30,
        eventType: isPreserved ? 'preserved_changes' : 'attempt',
        invocationId: attempt.invocationId,
        id: attempt.attemptId,
        details: {
          sliceId: attempt.sliceId,
          attemptNumber: attempt.attemptNumber,
          attemptKind: attempt.attemptKind,
          startedAt: attempt.startedAt,
          endedAt: attempt.endedAt,
          durationMs: attempt.durationMs,
          turnStatus: attempt.facts.turnStatus,
          turnSettled: attempt.facts.turnSettled,
          attemptCommitSha: attempt.facts.attemptCommitSha,
          changedPaths: attempt.facts.changedPaths,
          mutatedPaths: attempt.facts.mutatedPaths,
          executionError: attempt.facts.executionError,
          signalStatus: attempt.signals.signalStatus,
          workerSignal: attempt.signals.workerSignal,
          restoreAction: attempt.signals.restoreAction,
          restoredToSha: attempt.signals.restoredToSha,
          promptChars: attempt.promptChars,
          contractChars: attempt.contractChars,
          usage: attempt.facts.usage,
        },
      },
    });
  });

  input.verifications.forEach((v, idx) => {
    sortable.push({
      subOrder: v.commandIndex ?? idx,
      event: {
        timestamp: v.createdAt,
        timestampKind: 'recorded',
        tieOrder: 40,
        eventType: 'verification',
        invocationId: v.invocationId,
        id: v.verificationId,
        details: {
          sliceId: v.sliceId,
          attemptId: v.attemptId,
          phase: v.phase,
          commandIndex: v.commandIndex,
          command: v.command,
          passed: v.passed,
          exitCode: v.exitCode,
          timedOut: v.timedOut,
          processSettled: v.processSettled,
          durationMs: v.durationMs,
          stdoutLogPath: v.stdoutLogPath,
          stderrLogPath: v.stderrLogPath,
          stdoutFileTruncated: v.stdoutFileTruncated,
          stderrFileTruncated: v.stderrFileTruncated,
          logPersistError: v.logPersistError,
        },
      },
    });
  });

  input.decisionCalls.forEach((call, idx) => {
    const action = call.decisionJson && typeof call.decisionJson.action === 'string'
      ? call.decisionJson.action
      : null;
    sortable.push({
      subOrder: idx,
      event: {
        timestamp: call.startedAt ?? call.createdAt,
        timestampKind: 'started',
        tieOrder: 50,
        eventType: 'decision_call',
        invocationId: call.invocationId,
        id: call.callId,
        details: {
          kind: call.kind,
          role: call.role,
          sourceAttemptId: call.sourceAttemptId,
          parentCallId: call.parentCallId,
          trigger: call.trigger,
          model: call.model,
          effort: call.effort,
          startedAt: call.startedAt,
          endedAt: call.endedAt,
          durationMs: call.durationMs,
          action,
          errorMessage: call.errorMessage,
          promptChars: call.promptChars,
          contractChars: call.contractChars,
          usage: call.usage,
        },
      },
    });
  });

  sortable.sort((a, b) => {
    if (a.event.timestamp !== b.event.timestamp) {
      return a.event.timestamp < b.event.timestamp ? -1 : 1;
    }
    if (a.event.tieOrder !== b.event.tieOrder) {
      return a.event.tieOrder - b.event.tieOrder;
    }
    if (a.subOrder !== b.subOrder) {
      return a.subOrder - b.subOrder;
    }
    return a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0;
  });

  return sortable.map((entry) => entry.event);
}
