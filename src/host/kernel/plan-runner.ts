// Unified Fresh-Session Host loop for `moon-relay-kernel next --plan|--prompt|--doc`.
// Consumes all 7 Kernel `next.action.type` values (`implement`, `fix`, `review`,
// `report`, `finalize`, `blocked`, `done`) and `getExecutableSteps(runId).mode`
// (`sequential` / `parallel`) in one loop:
// - Opens a fresh session (`thread/start`) at every implementation, fix, and
//   sequential step boundary (no `activeThreadId` / `thread/resume`).
// - Delegates parallel batches strictly when Kernel `getExecutableSteps(runId).mode === 'parallel'`
//   directly to the canonical `dispatchKernelParallel` (`parallel-dispatcher.ts`)
//   for real per-Step `bindStepAttempt`, `recordStepResult`, Owner Fence, and
//   `settleParallelResult`.
// - Persists and injects `saveKernelLoopHandoff` (including Dead-End Journal) and
//   `model-capsule-view` knowledge projection (`relevantProjectKnowledge` / `taskKnowledge`).
// - Calls `buildUsageReceipt` -> `controlPlane.recordModelUsage` on every turn.
// - Handles `report` / `finalize` directly with 0 model turns.
// - Supports interactive/CLI user answers on `blocked` / `needs_input` / ambiguity
//   and revises + resumes the same Run.
// - Projects requirement outcomes directly from Kernel Trust Authority.

import path from 'node:path';
import { mkdir, realpath } from 'node:fs/promises';
import type { createKernelControlPlane } from './control-plane-runtime.js';
import {
  createCodexAppServerTransport,
  type CodexAppServerProcessInfo,
  type CodexAppServerTransportOptions,
  type CodexAppServerTurnResult,
} from './codex-app-server-transport.js';
import {
  CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
  isPlanWorkerTurnDone,
  parsePlanWorkerOutput,
  type PlanWorkerOutput,
} from './adapters/codex.js';
import { resolveCodexModelPolicy } from './codex-model-policy.js';
import { createHostRoutingBridge } from './host-routing.js';
import { createKernelHostReviewBridge } from './lifecycle-bridge.js';
import {
  readLatestKernelLoopHandoff,
  saveKernelLoopHandoff,
  type LoopDeadEndEntry,
} from './loop-handoff.js';
import { dispatchKernelParallel } from './parallel-dispatcher.js';
import { buildUsageReceipt } from './usage-receipt.js';
import {
  buildPlanDeveloperInstructions,
  buildPlanDynamicTail,
  buildPlanParallelWorkerPrompt,
  buildPlanSessionPrompt,
  buildPlanStaticPrefix,
  parsePlanToTaskContract,
  type PlanAmbiguity,
  type PlanFixContext,
  type PlanIntakeResult,
  type PlanTaskContractInput,
} from './plan-intake.js';
import {
  buildFreshSessionRepositoryContext,
  inspectTestIntegrityDiff,
  projectTrustAuthorityRequirements,
  resolveReportEvidencePlans,
  type TestIntegrityWarning,
  type TrustRequirementOutcome,
} from './host-session-loop-helpers.js';
import { observeWorkspaceIdentity } from './workspace/workspace-identity.js';
import type { NativeExecutionObservation } from './adapter-dispatch.js';
import {
  verifyWriterGroupExited,
  type WriterExclusionVerification,
} from './writer-exclusion.js';
import {
  createFinalizationIncompleteError,
  UNRECOVERABLE_FINALIZATION_STATUSES,
} from '../../kernel/run/invocation-resolver.js';
import { createOpaqueRunId } from '../../kernel/run/run-identity.js';
import { normalizeTaskContract } from '../../kernel/task/task-contract.js';

type KernelControlPlane = Awaited<ReturnType<typeof createKernelControlPlane>>;
type UnknownRecord = Record<string, unknown>;

export type PlanRequirementOutcome = TrustRequirementOutcome;

export interface PlanWaiverInput {
  obligationId: string;
  reason: string;
  approvalReceipt: string;
  approvedBy?: string;
}

export interface ParallelTrackRecord {
  trackId: string;
  title: string;
  workspaceRoot: string;
  attemptId: string | null;
  threadId: string | null;
  turnId: string | null;
  turnStatus: CodexAppServerTurnResult['turnStatus'];
  workerOutput: PlanWorkerOutput | null;
  workerOutputFailureCode: string | null;
  changedPaths: string[];
  writerExclusion: WriterExclusionVerification | null;
  appServerExited: boolean;
}

export interface PlanRunnerTurnRecord {
  attemptNumber: number;
  actionType: string;
  stepId: string;
  attemptId: string;
  capsuleId: string | null;
  threadId: string | null;
  turnId: string | null;
  resumedThread: false;
  turnStatus: CodexAppServerTurnResult['turnStatus'];
  workerOutput: PlanWorkerOutput | null;
  workerOutputFailureCode: string | null;
  changedPaths: string[];
  commandEventCount: number;
  processInfo: CodexAppServerProcessInfo;
  appServerExited: boolean;
  writerExclusion: WriterExclusionVerification | null;
  reportStatus: string | null;
  reportSettledCount: number;
  usageRecorded: boolean;
  testIntegrityWarnings: TestIntegrityWarning[];
}

export interface BlockedUserInputResponse {
  resume: boolean;
  answer?: string;
  revisedRequirements?: string[];
  waivers?: readonly PlanWaiverInput[];
}

export interface RunKernelPlanInput {
  controlPlane: KernelControlPlane;
  projectRoot: string;
  runtimeHome: string;
  planText: string;
  sourceKind?: 'plan' | 'prompt' | 'doc';
  assumeDefaults?: boolean;
  resumeAnswer?: string | null;
  explicitRunId?: string | null;
  envRunId?: string | null;
  invocationIntent?: string | null;
  locatorUnresolved?: boolean;
  locatorCandidateRunIds?: readonly string[];
  model?: string | null;
  effort?: string | null;
  maxTurns?: number;
  turnTimeoutMs?: number;
  transportOptions?: CodexAppServerTransportOptions;
  taskContractOverride?: Partial<PlanTaskContractInput>;
  reviewBridgeOptions?: Parameters<typeof createKernelHostReviewBridge>[0];
  waivers?: readonly PlanWaiverInput[];
  onBlockedInput?: (context: {
    runId: string;
    reason: string;
    guidance: string | null;
    ambiguities?: readonly PlanAmbiguity[];
  }) => Promise<BlockedUserInputResponse | null>;
  onLoopProgress?: (event: {
    runId: string;
    actionType: string;
    checklistText: string;
    requirements: readonly TrustRequirementOutcome[];
  }) => void;
  verifyWriterExclusion?: (
    processInfo: CodexAppServerProcessInfo,
  ) => Promise<WriterExclusionVerification> | WriterExclusionVerification;
}

export interface RunKernelPlanResult {
  schemaVersion: 1;
  mode: 'plan-host';
  executionMode: 'single' | 'sequential' | 'parallel';
  runId: string;
  status: 'completed' | 'in-progress' | 'evidence-failed' | 'blocked' | 'failed';
  failureCode: string | null;
  completionQuality: string | null;
  objective: string;
  acceptance: string[];
  requirements: TrustRequirementOutcome[];
  checklistText: string;
  ambiguities: PlanAmbiguity[];
  assumptions: string[];
  userDecisions: string[];
  threadId: string | null;
  turns: PlanRunnerTurnRecord[];
  parallelTracks?: ParallelTrackRecord[];
  parallelDispatchResult?: UnknownRecord | null;
  testIntegrityWarnings: TestIntegrityWarning[];
  usageReceiptsRecorded: number;
  changedPaths: string[];
  report: UnknownRecord | null;
  next: UnknownRecord | null;
}

const DEFAULT_MAX_TURNS = 8;
const MAX_DIRECT_SETTLEMENT_RETRIES = 4;

const asRecord = (value: unknown): UnknownRecord => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {}
);

const asRecords = (value: unknown): UnknownRecord[] => (
  Array.isArray(value) ? value.map(asRecord) : []
);

const resolvePlanModelAndEffort = ({
  controlPlane,
  runId,
  explicitModel,
  explicitEffort,
}: {
  controlPlane: KernelControlPlane;
  runId: string;
  explicitModel?: string | null;
  explicitEffort?: string | null;
}): { model: string; effort: string } => {
  if (explicitModel?.trim() && explicitEffort?.trim()) {
    return { model: explicitModel.trim(), effort: explicitEffort.trim() };
  }
  let executionClass: unknown = null;
  try {
    const decision = createHostRoutingBridge({ controlPlane }).decideModelRoute(runId, { actionKind: 'implement' });
    executionClass = decision?.executionClass ?? null;
  } catch {
    // Fall back to standard Codex execution class when route telemetry is unavailable.
  }
  const policy = resolveCodexModelPolicy({
    executionClass,
    actionKind: 'implement',
    userRequested: {
      ...(explicitModel?.trim() ? { model: explicitModel.trim() } : {}),
      ...(explicitEffort?.trim() ? { effort: explicitEffort.trim() } : {}),
    },
  });
  return {
    model: explicitModel?.trim() || String(policy.model),
    effort: explicitEffort?.trim() || String(policy.effort),
  };
};

const recordTurnUsageReceipt = async ({
  controlPlane,
  runId,
  stepId,
  model,
  effort,
  startedAt,
  finishedAt,
  turnResult,
}: {
  controlPlane: KernelControlPlane;
  runId: string;
  stepId: string | null;
  model: string;
  effort: string;
  startedAt: string;
  finishedAt: string;
  turnResult: CodexAppServerTurnResult;
}): Promise<boolean> => {
  try {
    let decision: UnknownRecord | null = null;
    try {
      decision = asRecord(createHostRoutingBridge({ controlPlane }).decideModelRoute(runId, { actionKind: 'implement' }));
    } catch {
      // Telemetry never gates execution.
    }
    const capabilities = {
      surface: 'codex',
      supportsPromptCache: true,
      supportsUsageTokens: true,
      supportsCacheReadTokens: true,
      supportsCacheWriteTokens: true,
    };
    const resolution = {
      surface: 'codex',
      model,
      effort,
      modelClass: typeof decision?.modelClass === 'string' ? decision.modelClass : 'value_coding',
      executionClass: decision?.executionClass ?? null,
      source: 'invocation-override' as const,
      enforcementIntent: 'advisory' as const,
    };
    const receipt = buildUsageReceipt({
      decision: {
        ...(decision || {}),
        runId,
        role: 'implementer',
        actionKind: 'implement',
        modelClass: resolution.modelClass,
      },
      capabilities,
      strategy: 'session',
      resolution,
      actorSessionId: turnResult.threadId || null,
      startedAt,
      finishedAt,
      stepId,
      dispatch: {
        ...(turnResult.usage || {}),
        reasoningTokens: turnResult.usage?.reasoningOutputTokens,
        resolvedModel: turnResult.resolvedModel || model,
        resolvedEffort: turnResult.resolvedEffort || effort,
        resultStatus: turnResult.turnStatus === 'unknown' ? 'abandoned' : turnResult.turnStatus,
        dispatchMechanism: 'codex-app-server',
      },
    });
    await controlPlane.recordModelUsage(runId, receipt, { lateObservation: true });
    return true;
  } catch {
    return false;
  }
};

const bootstrapPlanRun = async ({
  controlPlane,
  intake,
  taskContract,
  explicitRunId = null,
  envRunId = null,
  invocationIntent = null,
  locatorUnresolved = false,
  locatorCandidateRunIds = [],
}: {
  controlPlane: KernelControlPlane;
  intake: PlanIntakeResult;
  taskContract: PlanTaskContractInput;
  explicitRunId?: string | null;
  envRunId?: string | null;
  invocationIntent?: string | null;
  locatorUnresolved?: boolean;
  locatorCandidateRunIds?: readonly string[];
}): Promise<{ runId: string; directive: UnknownRecord }> => {
  const effectiveIntent = invocationIntent || (locatorUnresolved ? 'new-task' : null);
  let invocation;
  if (locatorUnresolved && !explicitRunId) {
    const candidateIds = new Set(locatorCandidateRunIds.filter(Boolean));
    let freshId = createOpaqueRunId();
    while (candidateIds.has(freshId)) {
      freshId = createOpaqueRunId();
    }
    invocation = {
      mode: 'create' as const,
      runId: freshId,
      predecessorRunId: null,
      binding: null,
      reason: 'locator-unresolved-fresh-plan-run',
      taskContract: normalizeTaskContract(taskContract),
      changeClass: null,
    };
  } else {
    invocation = controlPlane.resolveBoundInvocation({
      explicitRunId,
      envRunId: locatorUnresolved ? null : envRunId,
      taskContract,
      invocationIntent: effectiveIntent,
    });
  }

  let directive: UnknownRecord;
  if (invocation.mode === 'successor') {
    const successor = await controlPlane.startSuccessor({
      invocation,
      objective: intake.objective,
      taskContract,
    });
    directive = asRecord(successor.next);
  } else if (invocation.mode === 'finalization-retry') {
    const status = String(asRecord(invocation.binding).finalizationStatus || '');
    if (UNRECOVERABLE_FINALIZATION_STATUSES.has(status)) {
      throw createFinalizationIncompleteError(invocation);
    }
    directive = asRecord(await controlPlane.next(invocation.runId));
  } else if (invocation.mode === 'done') {
    directive = asRecord(await controlPlane.next(invocation.runId));
  } else {
    const ensured = await controlPlane.ensureRun({
      runId: invocation.runId,
      objective: intake.objective,
      taskContract,
    });
    directive = asRecord(ensured.next);
  }

  const runId = String(directive.runId || invocation.runId);
  if (asRecord(directive.action).type === 'baseline-required') {
    const commandRefs = Array.isArray(asRecord(directive.action).commandRefs)
      ? (asRecord(directive.action).commandRefs as unknown[]).filter((entry): entry is string => typeof entry === 'string')
      : [];
    await controlPlane.captureBaseline(runId, { commandRefs });
    directive = asRecord(await controlPlane.next(runId));
  }

  return { runId, directive };
};

const buildFixContextFromReport = ({
  attemptNumber,
  reportResult,
  requirements,
}: {
  attemptNumber: number;
  reportResult: UnknownRecord;
  requirements: readonly TrustRequirementOutcome[];
}): PlanFixContext => {
  const failures = asRecords(reportResult.failures);
  const executed = asRecords(reportResult.executed);
  const verificationOutputs = failures.map((failure) => {
    const matchedExec = executed.find((entry) => String(entry.obligationId) === String(failure.obligationId));
    return {
      obligationId: String(failure.obligationId || 'verification'),
      commandRef: typeof failure.commandRef === 'string'
        ? failure.commandRef
        : (typeof failure.command === 'string' ? failure.command : null),
      exitCode: typeof failure.exitCode === 'number'
        ? failure.exitCode
        : (typeof matchedExec?.exitCode === 'number' ? matchedExec.exitCode : null),
      errorSummary: typeof failure.errorSummary === 'string' ? failure.errorSummary : null,
      outputExcerpt: typeof matchedExec?.outputExcerpt === 'string' ? matchedExec.outputExcerpt : null,
    };
  });
  const unmetRequirements = requirements
    .filter((req) => req.status !== 'verified' && req.status !== 'waived')
    .map((req) => ({
      id: req.id,
      statement: req.statement,
      expected: req.statement,
      observed: req.observed,
    }));
  const failureSummary = verificationOutputs
    .map((entry) => entry.errorSummary || `${entry.obligationId} failed`)
    .filter(Boolean)
    .join('; ') || String(reportResult.errorSummary || reportResult.status || 'verification failed');
  return {
    attemptNumber,
    unmetRequirements,
    failureSummary,
    verificationOutputs,
  };
};

const applyRequestedWaivers = async (
  controlPlane: KernelControlPlane,
  runId: string,
  waivers: readonly PlanWaiverInput[] | undefined,
): Promise<void> => {
  if (!waivers || waivers.length === 0) return;
  for (const waiver of waivers) {
    if (!waiver.obligationId || !waiver.approvalReceipt) continue;
    await controlPlane.addWaiver(runId, {
      obligationId: waiver.obligationId,
      reason: waiver.reason || 'Environment-constrained approved waiver',
      approvalReceipt: waiver.approvalReceipt,
      approvedBy: waiver.approvedBy || 'operator',
    });
  }
};

export async function runHostSessionLoop({
  controlPlane,
  projectRoot,
  runtimeHome,
  planText,
  sourceKind = 'plan',
  assumeDefaults = false,
  resumeAnswer = null,
  explicitRunId = null,
  envRunId = null,
  invocationIntent = null,
  locatorUnresolved = false,
  locatorCandidateRunIds = [],
  model: explicitModel = null,
  effort: explicitEffort = null,
  maxTurns = DEFAULT_MAX_TURNS,
  turnTimeoutMs = 600_000,
  transportOptions = undefined,
  taskContractOverride = undefined,
  reviewBridgeOptions = undefined,
  waivers = undefined,
  onBlockedInput = undefined,
  onLoopProgress = undefined,
  verifyWriterExclusion = undefined,
}: RunKernelPlanInput): Promise<RunKernelPlanResult> {
  const intake = parsePlanToTaskContract(planText, { assumeDefaults, sourceKind });
  const effectiveContract: PlanTaskContractInput = taskContractOverride
    ? { ...intake.taskContract, ...taskContractOverride }
    : intake.taskContract;
  const ownerRoot = await realpath(projectRoot);
  const runtimeRoot = await realpath(runtimeHome);
  const turnLimit = Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : DEFAULT_MAX_TURNS;

  const { runId, directive: initialDirective } = await bootstrapPlanRun({
    controlPlane,
    intake,
    taskContract: effectiveContract,
    explicitRunId,
    envRunId,
    invocationIntent,
    locatorUnresolved,
    locatorCandidateRunIds,
  });

  await applyRequestedWaivers(controlPlane, runId, waivers);

  const turns: PlanRunnerTurnRecord[] = [];
  const parallelTracks: ParallelTrackRecord[] = [];
  const allIntegrityWarnings: TestIntegrityWarning[] = [];
  const deadEnds: LoopDeadEndEntry[] = [];
  const userDecisions: string[] = [];
  let activeConstraints = [...intake.constraints];
  let activeAcceptance = [...intake.acceptance];
  let activeAmbiguities = [...intake.ambiguities];
  let parallelDispatchResult: UnknownRecord | null = null;
  let usageReceiptsRecorded = 0;
  let latestChangedPaths: string[] = [];
  let latestReport: UnknownRecord | null = null;
  let latestThreadId: string | null = null;

  const repositoryContext = await buildFreshSessionRepositoryContext({
    controlPlane,
    runId,
    directive: initialDirective,
  });
  let staticPrefix = buildPlanStaticPrefix({
    planText: intake.rawPlan,
    acceptance: activeAcceptance,
    constraints: activeConstraints,
    nonGoals: intake.nonGoals,
    repositoryContext,
  });

  const applyUserDecisionToRun = async (response: BlockedUserInputResponse): Promise<UnknownRecord> => {
    await applyRequestedWaivers(controlPlane, runId, response.waivers);
    const trimmedAnswer = typeof response.answer === 'string' ? response.answer.trim() : '';
    const addedReqs = Array.isArray(response.revisedRequirements)
      ? response.revisedRequirements.map((r) => String(r).trim()).filter(Boolean)
      : [];

    if (trimmedAnswer || addedReqs.length > 0) {
      if (trimmedAnswer) {
        const decisionConstraint = `[User Decision] ${trimmedAnswer}`;
        userDecisions.push(trimmedAnswer);
        if (!activeConstraints.includes(decisionConstraint)) {
          activeConstraints = [...activeConstraints, decisionConstraint];
        }
      }
      if (addedReqs.length > 0) {
        activeAcceptance = [...new Set([...activeAcceptance, ...addedReqs])];
      }

      // Revise the durable Kernel Task Contract in-place on the SAME Run.
      const currentRun = await controlPlane.getRun(runId);
      const currentContract = asRecord(currentRun?.taskContract);
      const revised = normalizeTaskContract({
        ...currentContract,
        objective: currentRun?.objective || intake.objective,
        acceptance: activeAcceptance,
        constraints: activeConstraints,
        nonGoals: intake.nonGoals,
      });
      await controlPlane.reviseContract(runId, revised);
      staticPrefix = buildPlanStaticPrefix({
        planText: intake.rawPlan,
        acceptance: activeAcceptance,
        constraints: activeConstraints,
        nonGoals: intake.nonGoals,
        repositoryContext,
      });
    }

    const latestRun = await controlPlane.getRun(runId);
    if (latestRun?.status === 'blocked' && typeof controlPlane.stateStore?.resumeBlockedRun === 'function') {
      controlPlane.stateStore.resumeBlockedRun(runId);
    }
    return asRecord(await controlPlane.next(runId));
  };

  let directive = initialDirective;

  // Apply `--answer <text>` immediately when resuming a Run non-interactively.
  if (resumeAnswer && resumeAnswer.trim()) {
    activeAmbiguities = [];
    directive = await applyUserDecisionToRun({ resume: true, answer: resumeAnswer.trim() });
  }

  const buildResult = async ({
    status,
    failureCode,
    directive: finalDirective,
  }: {
    status: RunKernelPlanResult['status'];
    failureCode: string | null;
    directive: UnknownRecord | null;
  }): Promise<RunKernelPlanResult> => {
    const projected = await projectTrustAuthorityRequirements(controlPlane, runId);
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      executionMode: intake.executionMode,
      runId,
      status,
      failureCode,
      completionQuality: projected.completionQuality,
      objective: intake.objective,
      acceptance: activeAcceptance,
      requirements: projected.requirements,
      checklistText: projected.checklistText,
      ambiguities: activeAmbiguities,
      assumptions: intake.assumptions,
      userDecisions,
      threadId: latestThreadId,
      turns,
      ...(parallelTracks.length > 0 ? { parallelTracks } : {}),
      ...(parallelDispatchResult ? { parallelDispatchResult } : {}),
      testIntegrityWarnings: allIntegrityWarnings,
      usageReceiptsRecorded,
      changedPaths: latestChangedPaths,
      report: latestReport,
      next: finalDirective,
    };
  };

  // High-risk ambiguities block identically in interactive and non-interactive
  // modes unless `--assume-defaults` or `--answer` was supplied.
  if (activeAmbiguities.length > 0) {
    if (onBlockedInput) {
      const response = await onBlockedInput({
        runId,
        reason: 'high_risk_ambiguity_requires_decision',
        guidance: `Resolve high-risk ambiguities before mutating code: ${activeAmbiguities.map((a) => a.question).join('; ')}`,
        ambiguities: activeAmbiguities,
      });
      if (!response?.resume) {
        return buildResult({
          status: 'blocked',
          failureCode: 'high_risk_ambiguity_requires_decision',
          directive,
        });
      }
      activeAmbiguities = [];
      directive = await applyUserDecisionToRun(response);
    } else {
      return buildResult({
        status: 'blocked',
        failureCode: 'high_risk_ambiguity_requires_decision',
        directive,
      });
    }
  }

  const { model, effort } = resolvePlanModelAndEffort({
    controlPlane,
    runId,
    explicitModel,
    explicitEffort,
  });

  // Load any previously persisted loop handoff (e.g. when resuming a Run).
  const initialHandoff = await readLatestKernelLoopHandoff({
    controlPlane,
    runtimeHome: runtimeRoot,
    runId,
  });
  let latestHandoffContext = initialHandoff?.context || '';
  let fixContext: PlanFixContext | null = null;
  let modelTurnsUsed = 0;
  let directSettlementRetries = 0;
  let loopIterations = 0;
  const maxLoopIterations = turnLimit * 4 + 8;

  while (loopIterations < maxLoopIterations) {
    loopIterations += 1;
    const action = asRecord(directive.action);
    const actionType = String(action.type || '');

    // 1. `done`: authoritative Kernel completion.
    if (actionType === 'done') {
      const result = await buildResult({ status: 'completed', failureCode: null, directive });
      onLoopProgress?.({
        runId,
        actionType: 'done',
        checklistText: result.checklistText,
        requirements: result.requirements,
      });
      return result;
    }

    // 2. `report` / `finalize`: 0 model turns — Host settles directly.
    if (actionType === 'report' || actionType === 'finalize') {
      if (actionType === 'finalize') {
        const finStatus = String(action.finalizationStatus || '');
        if (UNRECOVERABLE_FINALIZATION_STATUSES.has(finStatus)) {
          return buildResult({
            status: 'blocked',
            failureCode: `finalization_${finStatus || 'unrecoverable'}`,
            directive,
          });
        }
      }
      directSettlementRetries += 1;
      if (directSettlementRetries > MAX_DIRECT_SETTLEMENT_RETRIES) {
        return buildResult({
          status: 'blocked',
          failureCode: `direct_${actionType}_retry_exhausted`,
          directive,
        });
      }
      const directReport = asRecord(await controlPlane.report(runId, {
        summary: actionType === 'finalize'
          ? 'Host direct finalization retry.'
          : 'Host direct settlement report.',
      }));
      latestReport = directReport;
      const reportNext = asRecord(directReport.next);
      directive = Object.keys(reportNext).length > 0 ? reportNext : asRecord(await controlPlane.next(runId));
      continue;
    }

    // 3. `review`: invoke existing lifecycle-bridge independent review & settle.
    if (actionType === 'review') {
      const bridge = createKernelHostReviewBridge({
        runtimeHome: runtimeRoot,
        ...(reviewBridgeOptions || {}),
      });
      const reviewOutcome = asRecord(await bridge.dispatchReview({
        controlPlane,
        runId,
        modelInput: directive,
      }));
      const reviewStatus = String(reviewOutcome.status || 'blocked');
      if (reviewStatus === 'blocked' || reviewStatus === 'proof-settlement-failed' || reviewStatus === 'settlement-blocked') {
        return buildResult({
          status: 'blocked',
          failureCode: String(reviewOutcome.blockedReason || asRecord(reviewOutcome.blocker).reason || 'review_blocked'),
          directive,
        });
      }
      directive = asRecord(await controlPlane.next(runId));
      const projected = await projectTrustAuthorityRequirements(controlPlane, runId);
      onLoopProgress?.({
        runId,
        actionType: 'review',
        checklistText: projected.checklistText,
        requirements: projected.requirements,
      });
      continue;
    }

    // 4. `blocked`: surface reason/guidance, or receive user input and revise/resume same Run.
    if (actionType === 'blocked') {
      const reason = String(directive.blockedReason || action.reason || 'run_blocked');
      const guidance = typeof action.guidance === 'string' ? action.guidance : null;
      if (onBlockedInput) {
        const response = await onBlockedInput({ runId, reason, guidance });
        if (response?.resume) {
          directive = await applyUserDecisionToRun(response);
          continue;
        }
      }
      return buildResult({ status: 'blocked', failureCode: reason, directive });
    }

    if (actionType !== 'implement' && actionType !== 'fix') {
      return buildResult({
        status: 'blocked',
        failureCode: String(directive.blockedReason || action.reason || `unsupported_action_${actionType || 'unknown'}`),
        directive,
      });
    }

    // 5 & 6. `implement` (`parallel` via canonical `dispatchKernelParallel` OR `sequential`) and `fix`.
    if (modelTurnsUsed >= turnLimit) {
      return buildResult({
        status: 'evidence-failed',
        failureCode: 'plan_max_turns_exhausted',
        directive,
      });
    }

    const run = await controlPlane.getRun(runId);
    const executable = controlPlane.getExecutableSteps(runId);

    // 5a. Parallel batch ONLY when Kernel `getExecutableSteps(runId).mode === 'parallel'`.
    // Delegates directly to canonical `dispatchKernelParallel` for real per-Step
    // `bindStepAttempt`, `recordStepResult`, Owner Fence, integration proof, and
    // `settleParallelResult`.
    if (actionType === 'implement' && executable.mode === 'parallel' && executable.steps.length >= 2) {
      modelTurnsUsed += 1;
      const parallelAdapter = {
        surface: 'codex',
        capabilities: {
          surface: 'codex',
          supportsConcurrentSessions: true,
          supportsIsolatedWorkingDirectory: true,
          supportsPerSessionEnvironment: true,
        },
      };

      const discoveredCommands = controlPlane.discoverProjectCommands();
      const integrationCommandRef = (
        discoveredCommands.find((c) => c.commandClass === 'e2e')?.commandRef
        || discoveredCommands.find((c) => c.commandClass === 'integration-test')?.commandRef
        || discoveredCommands.find((c) => c.commandClass === 'unit-test')?.commandRef
        || null
      );

      const dispatchOutcome = asRecord(await dispatchKernelParallel({
        controlPlane,
        runId,
        adapter: parallelAdapter,
        projectRoot: ownerRoot,
        runtimeHome: runtimeRoot,
        ...(integrationCommandRef ? { actionContext: { integrationVerification: { commandRef: integrationCommandRef } } } : {}),
        dispatchStep: async ({ hosted, step, workspace }) => {
          const stepIndex = executable.steps.findIndex((s) => s.stepId === step.stepId);
          const hostedDirective = asRecord(hosted.hostDirective);
          const canonicalAttemptId = typeof hostedDirective.attemptId === 'string'
            ? hostedDirective.attemptId
            : (typeof asRecord(hostedDirective.attempt).attemptId === 'string'
              ? String(asRecord(hostedDirective.attempt).attemptId)
              : `parallel-step-${step.stepId}`);
          const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, canonicalAttemptId);
          await mkdir(reservationRoot, { recursive: true, mode: 0o700 });

          const transport = await createCodexAppServerTransport({
            ...transportOptions,
            cwd: workspace.workspaceRoot,
            detachedProcessGroup: true,
          });
          const processInfo = transport.processInfo();
          const startedAt = new Date().toISOString();
          let turnResult: CodexAppServerTurnResult;
          let appServerExited = false;
          try {
            turnResult = await transport.runTurn({
              cwd: workspace.workspaceRoot,
              prompt: buildPlanParallelWorkerPrompt({
                staticPrefix,
                trackIndex: stepIndex >= 0 ? stepIndex : 0,
                totalTracks: executable.steps.length,
                trackTitle: String(step.objective || step.stepId),
                stepId: step.stepId,
              }),
              developerInstructions: buildPlanDeveloperInstructions(),
              model,
              effort,
              timeoutMs: turnTimeoutMs,
              outputSchema: CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
              executionOwner: {
                runId,
                stepId: step.stepId,
                attemptId: canonicalAttemptId,
                workspaceId: workspace.workspaceId,
              },
              onNativeExecution: () => {},
              writableWorker: { reservationRoot },
              ephemeral: false,
            });
          } finally {
            const closeResult = await transport.close().catch(() => ({ appServerExited: false }));
            appServerExited = closeResult.appServerExited;
          }
          const finishedAt = new Date().toISOString();
          if (turnResult.threadId) latestThreadId = turnResult.threadId;

          const usageRecorded = await recordTurnUsageReceipt({
            controlPlane,
            runId,
            stepId: step.stepId,
            model,
            effort,
            startedAt,
            finishedAt,
            turnResult,
          });
          if (usageRecorded) usageReceiptsRecorded += 1;

          const parsed = parsePlanWorkerOutput(turnResult.finalMessage);
          const exclusion = verifyWriterExclusion
            ? await verifyWriterExclusion(processInfo)
            : await verifyWriterGroupExited(processInfo);
          const obs = observeWorkspaceIdentity({ projectRoot: workspace.workspaceRoot });
          const stepChangedPaths = Array.isArray(obs.changedPaths) ? [...obs.changedPaths].sort() : [];

          parallelTracks.push({
            trackId: step.stepId,
            title: String(step.objective || step.stepId),
            workspaceRoot: workspace.workspaceRoot,
            attemptId: canonicalAttemptId,
            threadId: turnResult.threadId || null,
            turnId: turnResult.turnId || null,
            turnStatus: turnResult.turnStatus,
            workerOutput: parsed.ok ? parsed.output : null,
            workerOutputFailureCode: parsed.ok ? null : parsed.failureCode,
            changedPaths: stepChangedPaths,
            writerExclusion: exclusion,
            appServerExited,
          });

          if (turnResult.turnStatus !== 'completed' || !parsed.ok || !isPlanWorkerTurnDone(parsed.output.status) || !exclusion.verified) {
            return {
              status: 'failed',
              resultStatus: 'failed',
              errorSummary: !parsed.ok
                ? parsed.failureCode
                : !exclusion.verified
                  ? (exclusion.reason || 'writer_exclusion_unconfirmed')
                  : (parsed.output.blocker || `parallel_turn_${turnResult.turnStatus}`),
              actorSessionId: turnResult.threadId || null,
              startedAt,
              finishedAt,
            };
          }

          return {
            status: 'completed',
            resultStatus: 'completed',
            actorSessionId: turnResult.threadId || null,
            startedAt,
            finishedAt,
            report: {
              summary: parsed.output.summary,
              stepId: step.stepId,
              attemptId: canonicalAttemptId,
              changedPaths: stepChangedPaths,
            },
          };
        },
      }));

      parallelDispatchResult = dispatchOutcome;
      const postParallelObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
      latestChangedPaths = Array.isArray(postParallelObs.changedPaths) ? [...postParallelObs.changedPaths].sort() : [];

      if (dispatchOutcome.status === 'passed') {
        directive = asRecord(await controlPlane.next(runId));
        const projected = await projectTrustAuthorityRequirements(controlPlane, runId);
        onLoopProgress?.({
          runId,
          actionType: String(asRecord(directive.action).type || 'implement'),
          checklistText: projected.checklistText,
          requirements: projected.requirements,
        });
        continue;
      }

      // If canonical parallel dispatch returned `fallback: true` (e.g. admission
      // declined parallel execution), fall through to sequential fresh-session execution.
      if (dispatchOutcome.fallback !== true) {
        // If canonical parallel dispatch did not pass (e.g. conflict/integration failure),
        // consult Kernel `next` — if Kernel offers a `fix` action, continue in the single loop;
        // otherwise surface the canonical parallel failure cleanly.
        const nextAfterParallel = asRecord(await controlPlane.next(runId));
        const nextAfterType = String(asRecord(nextAfterParallel.action).type || '');
        if (nextAfterType === 'fix' || nextAfterType === 'done' || nextAfterType === 'report' || nextAfterType === 'finalize' || nextAfterType === 'review') {
          directive = nextAfterParallel;
          continue;
        }
        return buildResult({
          status: 'blocked',
          failureCode: String(dispatchOutcome.failureCode || dispatchOutcome.reason || 'parallel_dispatch_failed'),
          directive: nextAfterParallel,
        });
      }
      modelTurnsUsed = Math.max(0, modelTurnsUsed - 1);
    }

    // 5b & 6. Single / sequential `implement` or `fix`: always open a FRESH session (`thread/start`).
    const currentStep = controlPlane.getCurrentStep(runId);
    if (!run?.workspaceId || (!currentStep?.stepId && actionType !== 'fix')) {
      return buildResult({
        status: 'blocked',
        failureCode: 'plan_run_step_unavailable',
        directive,
      });
    }

    if (modelTurnsUsed > 0 && currentStep?.stepId && controlPlane.detectStepStagnation(runId, { stepId: currentStep.stepId }).stagnant) {
      return buildResult({
        status: 'blocked',
        failureCode: 'plan_step_stagnant',
        directive,
      });
    }

    const attempt = currentStep?.stepId
      ? controlPlane.beginAttempt(runId, {
          stepId: currentStep.stepId,
          provenanceKind: 'owner-session',
          expectedContractRevision: run.contractRevision,
          planRevision: run.planRevision,
          mutationRevision: run.mutationRevision,
        })
      : null;
    if (currentStep?.stepId && !attempt?.attemptId) {
      return buildResult({
        status: 'blocked',
        failureCode: 'plan_attempt_unavailable',
        directive,
      });
    }

    const effectiveStepId = currentStep?.stepId || 'goal-fix';
    const effectiveAttemptId = attempt?.attemptId || `goal-fix-attempt-${modelTurnsUsed + 1}`;
    const capsuleId = typeof asRecord(directive.executionCapsule).capsuleId === 'string'
      ? String(asRecord(directive.executionCapsule).capsuleId)
      : (typeof attempt?.capsuleId === 'string' ? attempt.capsuleId : null);

    modelTurnsUsed += 1;
    const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, effectiveAttemptId);
    await mkdir(reservationRoot, { recursive: true, mode: 0o700 });

    const prompt = buildPlanSessionPrompt({
      staticPrefix,
      dynamicTail: buildPlanDynamicTail({
        actionType: actionType === 'fix' ? 'fix' : 'implement',
        stepId: effectiveStepId,
        stepObjective: currentStep?.objective || null,
        attemptNumber: modelTurnsUsed,
        attemptId: effectiveAttemptId,
        handoffContext: latestHandoffContext,
        fixContext: actionType === 'fix' ? fixContext : null,
        deadEnds,
      }),
    });

    const commandEvents: NativeExecutionObservation[] = [];
    const transport = await createCodexAppServerTransport({
      ...transportOptions,
      cwd: ownerRoot,
      detachedProcessGroup: true,
    });
    const processInfo = transport.processInfo();
    const startedAt = new Date().toISOString();
    let turnResult: CodexAppServerTurnResult;
    let appServerExited = false;
    try {
      turnResult = await transport.runTurn({
        cwd: ownerRoot,
        prompt,
        developerInstructions: buildPlanDeveloperInstructions(),
        model,
        effort,
        timeoutMs: turnTimeoutMs,
        outputSchema: CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
        executionOwner: {
          runId,
          stepId: effectiveStepId,
          attemptId: effectiveAttemptId,
          workspaceId: run.workspaceId,
        },
        onNativeExecution: (observation) => {
          commandEvents.push(observation);
        },
        writableWorker: { reservationRoot },
        ephemeral: false,
      });
    } finally {
      const closeResult = await transport.close().catch(() => ({ appServerExited: false }));
      appServerExited = closeResult.appServerExited;
    }
    const finishedAt = new Date().toISOString();
    if (turnResult.threadId) latestThreadId = turnResult.threadId;

    const usageRecorded = await recordTurnUsageReceipt({
      controlPlane,
      runId,
      stepId: effectiveStepId,
      model,
      effort,
      startedAt,
      finishedAt,
      turnResult,
    });
    if (usageRecorded) usageReceiptsRecorded += 1;

    const parsedOutput = parsePlanWorkerOutput(turnResult.finalMessage);
    const turnRecord: PlanRunnerTurnRecord = {
      attemptNumber: modelTurnsUsed,
      actionType,
      stepId: effectiveStepId,
      attemptId: effectiveAttemptId,
      capsuleId,
      threadId: turnResult.threadId || null,
      turnId: turnResult.turnId || null,
      resumedThread: false,
      turnStatus: turnResult.turnStatus,
      workerOutput: parsedOutput.ok ? parsedOutput.output : null,
      workerOutputFailureCode: parsedOutput.ok ? null : parsedOutput.failureCode,
      changedPaths: [],
      commandEventCount: commandEvents.length,
      processInfo,
      appServerExited,
      writerExclusion: null,
      reportStatus: null,
      reportSettledCount: 0,
      usageRecorded,
      testIntegrityWarnings: [],
    };
    turns.push(turnRecord);

    if (turnResult.turnStatus !== 'completed') {
      return buildResult({
        status: 'blocked',
        failureCode: `plan_turn_${turnResult.turnStatus}`,
        directive,
      });
    }
    if (!parsedOutput.ok) {
      return buildResult({
        status: 'blocked',
        failureCode: parsedOutput.failureCode,
        directive,
      });
    }

    // Handle `needs_input` interactively when `onBlockedInput` is wired; otherwise return `blocked` with question.
    if (parsedOutput.output.status === 'needs_input') {
      const question = parsedOutput.output.blocker || 'worker_needs_input';
      if (onBlockedInput) {
        const response = await onBlockedInput({
          runId,
          reason: 'worker_needs_input',
          guidance: question,
        });
        if (response?.resume) {
          directive = await applyUserDecisionToRun(response);
          continue;
        }
      }
      return buildResult({
        status: 'blocked',
        failureCode: question,
        directive,
      });
    }

    if (!isPlanWorkerTurnDone(parsedOutput.output.status)) {
      return buildResult({
        status: 'blocked',
        failureCode: parsedOutput.output.blocker || 'worker_reported_blocked',
        directive,
      });
    }

    const exclusion = verifyWriterExclusion
      ? await verifyWriterExclusion(processInfo)
      : await verifyWriterGroupExited(processInfo);
    turnRecord.writerExclusion = exclusion;
    if (!exclusion.verified) {
      return buildResult({
        status: 'blocked',
        failureCode: exclusion.reason || 'writer_exclusion_unconfirmed',
        directive,
      });
    }

    const preReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const observedChangedPaths = Array.isArray(preReportObs.changedPaths)
      ? [...preReportObs.changedPaths].sort()
      : [];
    turnRecord.changedPaths = observedChangedPaths;
    latestChangedPaths = observedChangedPaths;
    const turnIntegrityWarnings = inspectTestIntegrityDiff({
      projectRoot: ownerRoot,
      changedPaths: observedChangedPaths,
    });
    turnRecord.testIntegrityWarnings = turnIntegrityWarnings;
    allIntegrityWarnings.push(...turnIntegrityWarnings);
    const workerSummary = parsedOutput.output.summary;

    // Bind explicit per-requirement <-> test relations to report.evidencePlans.
    const evidencePlans = await resolveReportEvidencePlans({
      controlPlane,
      runId,
      projectRoot: ownerRoot,
      changedPaths: observedChangedPaths,
      workerSummary,
    });

    const reportResult = asRecord(await controlPlane.report(runId, {
      summary: workerSummary,
      ...(currentStep?.stepId ? { stepId: currentStep.stepId } : {}),
      ...(attempt?.attemptId ? { attemptId: attempt.attemptId } : {}),
      ...(capsuleId ? { capsuleId } : {}),
      planRevision: run.planRevision,
      ...(evidencePlans.length > 0 ? { evidencePlans: evidencePlans.map((entry) => ({ ...entry })) } : {}),
    }));
    latestReport = reportResult;
    turnRecord.reportSettledCount += 1;
    turnRecord.reportStatus = typeof reportResult.status === 'string' ? reportResult.status : null;

    const postReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const reportNext = asRecord(reportResult.next);
    const reportNextAction = asRecord(reportNext.action);
    const executedEntries = asRecords(reportResult.executed);
    const driftedDuringVerification = postReportObs.identity !== preReportObs.identity
      || executedEntries.some((entry) => entry.workspaceMutatedByProof === true);

    if (driftedDuringVerification) {
      return buildResult({
        status: 'blocked',
        failureCode: 'workspace_drifted_during_verification',
        directive: reportNext,
      });
    }

    const projected = await projectTrustAuthorityRequirements(controlPlane, runId);
    onLoopProgress?.({
      runId,
      actionType: String(reportNextAction.type || actionType),
      checklistText: projected.checklistText,
      requirements: projected.requirements,
    });

    if (reportResult.status === 'completed' || reportNextAction.type === 'done') {
      return buildResult({
        status: 'completed',
        failureCode: null,
        directive: reportNext,
      });
    }

    if (reportNextAction.type === 'fix') {
      fixContext = buildFixContextFromReport({
        attemptNumber: modelTurnsUsed,
        reportResult,
        requirements: projected.requirements,
      });
      deadEnds.push({
        attemptNumber: modelTurnsUsed,
        attemptId: effectiveAttemptId,
        stepId: effectiveStepId,
        errorSignature: fixContext.failureSummary.slice(0, 240),
        summary: workerSummary.slice(0, 240),
        expected: fixContext.unmetRequirements[0]?.expected || null,
        observed: fixContext.unmetRequirements[0]?.observed || null,
      });
    } else {
      fixContext = null;
    }

    const handoffSaved = await saveKernelLoopHandoff({
      controlPlane,
      runtimeHome: runtimeRoot,
      runId,
      report: reportResult,
      summary: workerSummary,
      notes: {
        decisions: userDecisions,
        deadEnds,
        remainingRisks: turnIntegrityWarnings.map((w) => w.detail),
      },
      boundaryMode: 'any-continuation',
    });
    if ('context' in handoffSaved && typeof handoffSaved.context === 'string') {
      latestHandoffContext = handoffSaved.context;
    }

    directive = Object.keys(reportNext).length > 0 ? reportNext : asRecord(await controlPlane.next(runId));
  }

  return buildResult({
    status: 'evidence-failed',
    failureCode: 'plan_max_turns_exhausted',
    directive,
  });
}

export const runKernelPlanSession = runHostSessionLoop;
