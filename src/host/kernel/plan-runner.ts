// Foreground CLI Host runner for `moon-relay-kernel next --plan <file>`.
// Owns plan intake, Run binding/revision, writable Codex App Server turns,
// and (in subsequent stages) OS Writer exclusion, attributed Kernel report
// settlement, and automatic same-thread `fix` continuation.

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
  parsePlanWorkerOutput,
  type PlanWorkerOutput,
} from './adapters/codex.js';
import { resolveCodexModelPolicy } from './codex-model-policy.js';
import { createHostRoutingBridge } from './host-routing.js';
import {
  buildPlanDeveloperInstructions,
  buildPlanInitialPrompt,
  parsePlanToTaskContract,
  type PlanIntakeResult,
} from './plan-intake.js';
import { observeWorkspaceIdentity } from './workspace/workspace-identity.js';
import type { NativeExecutionObservation } from './adapter-dispatch.js';
import {
  verifyWriterGroupExited,
  type WriterExclusionVerification,
} from './writer-exclusion.js';
import { createFinalizationIncompleteError } from '../../kernel/run/invocation-resolver.js';
import { createOpaqueRunId } from '../../kernel/run/run-identity.js';
import { normalizeTaskContract } from '../../kernel/task/task-contract.js';

type KernelControlPlane = Awaited<ReturnType<typeof createKernelControlPlane>>;
type UnknownRecord = Record<string, unknown>;

export interface PlanRunnerTurnRecord {
  attemptNumber: number;
  stepId: string;
  attemptId: string;
  capsuleId: string | null;
  threadId: string | null;
  turnId: string | null;
  resumedThread: boolean;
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
}

export interface RunKernelPlanInput {
  controlPlane: KernelControlPlane;
  projectRoot: string;
  runtimeHome: string;
  planText: string;
  explicitRunId?: string | null;
  envRunId?: string | null;
  invocationIntent?: string | null;
  locatorUnresolved?: boolean;
  locatorCandidateRunIds?: readonly string[];
  model?: string | null;
  effort?: string | null;
  turnTimeoutMs?: number;
  transportOptions?: CodexAppServerTransportOptions;
  verifyWriterExclusion?: (
    processInfo: CodexAppServerProcessInfo,
  ) => Promise<WriterExclusionVerification> | WriterExclusionVerification;
}

export interface RunKernelPlanResult {
  schemaVersion: 1;
  mode: 'plan-host';
  runId: string;
  status: 'turn-completed' | 'completed' | 'in-progress' | 'evidence-failed' | 'blocked' | 'failed';
  failureCode: string | null;
  objective: string;
  acceptance: string[];
  threadId: string | null;
  turns: PlanRunnerTurnRecord[];
  changedPaths: string[];
  report: UnknownRecord | null;
  next: UnknownRecord | null;
}

const asRecord = (value: unknown): UnknownRecord => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {}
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

const bootstrapPlanRun = async ({
  controlPlane,
  intake,
  explicitRunId = null,
  envRunId = null,
  invocationIntent = null,
  locatorUnresolved = false,
  locatorCandidateRunIds = [],
}: {
  controlPlane: KernelControlPlane;
  intake: PlanIntakeResult;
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
      taskContract: normalizeTaskContract(intake.taskContract),
      changeClass: null,
    };
  } else {
    invocation = controlPlane.resolveBoundInvocation({
      explicitRunId,
      envRunId: locatorUnresolved ? null : envRunId,
      taskContract: intake.taskContract,
      invocationIntent: effectiveIntent,
    });
  }

  let directive: UnknownRecord;
  if (invocation.mode === 'successor') {
    const successor = await controlPlane.startSuccessor({
      invocation,
      objective: intake.objective,
      taskContract: intake.taskContract,
    });
    directive = asRecord(successor.next);
  } else if (invocation.mode === 'finalization-retry') {
    throw createFinalizationIncompleteError(invocation);
  } else if (invocation.mode === 'done') {
    directive = asRecord(await controlPlane.next(invocation.runId));
  } else {
    const ensured = await controlPlane.ensureRun({
      runId: invocation.runId,
      objective: intake.objective,
      taskContract: intake.taskContract,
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

export async function runKernelPlanSession({
  controlPlane,
  projectRoot,
  runtimeHome,
  planText,
  explicitRunId = null,
  envRunId = null,
  invocationIntent = null,
  locatorUnresolved = false,
  locatorCandidateRunIds = [],
  model: explicitModel = null,
  effort: explicitEffort = null,
  turnTimeoutMs = 600_000,
  transportOptions = undefined,
  verifyWriterExclusion = undefined,
}: RunKernelPlanInput): Promise<RunKernelPlanResult> {
  const intake = parsePlanToTaskContract(planText);
  const ownerRoot = await realpath(projectRoot);
  const runtimeRoot = await realpath(runtimeHome);

  const { runId, directive } = await bootstrapPlanRun({
    controlPlane,
    intake,
    explicitRunId,
    envRunId,
    invocationIntent,
    locatorUnresolved,
    locatorCandidateRunIds,
  });

  const action = asRecord(directive.action);
  if (action.type === 'done') {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'completed',
      failureCode: null,
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: null,
      turns: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }
  if (action.type !== 'implement' && action.type !== 'fix') {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: String(directive.blockedReason || action.reason || 'plan_action_not_executable'),
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: null,
      turns: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const run = await controlPlane.getRun(runId);
  const currentStep = controlPlane.getCurrentStep(runId);
  if (!run?.workspaceId || !currentStep?.stepId) {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: 'plan_run_step_unavailable',
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: null,
      turns: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const { model, effort } = resolvePlanModelAndEffort({
    controlPlane,
    runId,
    explicitModel,
    explicitEffort,
  });

  const attempt = controlPlane.beginAttempt(runId, {
    stepId: currentStep.stepId,
    provenanceKind: 'owner-session',
    expectedContractRevision: run.contractRevision,
    planRevision: run.planRevision,
    mutationRevision: run.mutationRevision,
  });
  if (!attempt?.attemptId) {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: 'plan_attempt_unavailable',
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: null,
      turns: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const capsuleId = typeof asRecord(directive.executionCapsule).capsuleId === 'string'
    ? String(asRecord(directive.executionCapsule).capsuleId)
    : (typeof attempt.capsuleId === 'string' ? attempt.capsuleId : null);

  const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, attempt.attemptId);
  await mkdir(reservationRoot, { recursive: true, mode: 0o700 });

  const commandEvents: NativeExecutionObservation[] = [];
  const transport = await createCodexAppServerTransport({
    ...transportOptions,
    cwd: ownerRoot,
    detachedProcessGroup: true,
  });
  const processInfo = transport.processInfo();
  let turnResult: CodexAppServerTurnResult;
  let appServerExited = false;
  try {
    turnResult = await transport.runTurn({
      cwd: ownerRoot,
      prompt: buildPlanInitialPrompt({
        planText: intake.rawPlan,
        acceptance: intake.acceptance,
        constraints: intake.constraints,
        nonGoals: intake.nonGoals,
      }),
      developerInstructions: buildPlanDeveloperInstructions(),
      model,
      effort,
      timeoutMs: turnTimeoutMs,
      outputSchema: CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
      executionOwner: {
        runId,
        stepId: currentStep.stepId,
        attemptId: attempt.attemptId,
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

  const parsedOutput = parsePlanWorkerOutput(turnResult.finalMessage);
  const turnRecord: PlanRunnerTurnRecord = {
    attemptNumber: 1,
    stepId: currentStep.stepId,
    attemptId: attempt.attemptId,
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
  };

  if (turnResult.turnStatus !== 'completed') {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: `plan_turn_${turnResult.turnStatus}`,
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: turnRecord.threadId,
      turns: [turnRecord],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  if (!parsedOutput.ok) {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: parsedOutput.failureCode,
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: turnRecord.threadId,
      turns: [turnRecord],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  if (parsedOutput.output.status === 'blocked') {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: parsedOutput.output.blocker || 'worker_reported_blocked',
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: turnRecord.threadId,
      turns: [turnRecord],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  // Verify OS-level Writer exclusion BEFORE observing the workspace or
  // entering Kernel verification/settlement.
  const exclusion = verifyWriterExclusion
    ? await verifyWriterExclusion(processInfo)
    : await verifyWriterGroupExited(processInfo);
  turnRecord.writerExclusion = exclusion;
  if (!exclusion.verified) {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: exclusion.reason || 'writer_exclusion_unconfirmed',
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: turnRecord.threadId,
      turns: [turnRecord],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const preReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
  const observedChangedPaths = Array.isArray(preReportObs.changedPaths)
    ? [...preReportObs.changedPaths].sort()
    : [];
  turnRecord.changedPaths = observedChangedPaths;

  // Host attaches canonical Step/Attempt/Capsule attribution and omits
  // changedPaths so Kernel derives the authoritative Git change set.
  const settledAttempts = new Set<string>();
  let reportResult: UnknownRecord = {};
  if (!settledAttempts.has(attempt.attemptId)) {
    settledAttempts.add(attempt.attemptId);
    reportResult = asRecord(await controlPlane.report(runId, {
      summary: parsedOutput.output.summary,
      stepId: currentStep.stepId,
      attemptId: attempt.attemptId,
      ...(capsuleId ? { capsuleId } : {}),
      planRevision: run.planRevision,
    }));
    turnRecord.reportSettledCount += 1;
    turnRecord.reportStatus = typeof reportResult.status === 'string' ? reportResult.status : null;
  }

  const postReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
  const reportNext = asRecord(reportResult.next);
  const reportNextAction = asRecord(reportNext.action);
  const executedEntries = Array.isArray(reportResult.executed)
    ? reportResult.executed.map(asRecord)
    : [];
  const driftedDuringVerification = postReportObs.identity !== preReportObs.identity
    || executedEntries.some((entry) => entry.workspaceMutatedByProof === true);

  if (driftedDuringVerification) {
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      runId,
      status: 'blocked',
      failureCode: 'workspace_drifted_during_verification',
      objective: intake.objective,
      acceptance: intake.acceptance,
      threadId: turnRecord.threadId,
      turns: [turnRecord],
      changedPaths: observedChangedPaths,
      report: reportResult,
      next: reportNext,
    };
  }

  const finalStatus: RunKernelPlanResult['status'] = (
    reportResult.status === 'completed' || reportNextAction.type === 'done'
  )
    ? 'completed'
    : reportResult.status === 'evidence-failed'
      ? 'evidence-failed'
      : reportResult.status === 'in-progress'
        ? 'in-progress'
        : 'blocked';

  return {
    schemaVersion: 1,
    mode: 'plan-host',
    runId,
    status: finalStatus,
    failureCode: finalStatus === 'completed'
      ? null
      : String(reportResult.blockedReason || reportResult.errorCode || reportResult.status || 'plan_report_unsettled'),
    objective: intake.objective,
    acceptance: intake.acceptance,
    threadId: turnRecord.threadId,
    turns: [turnRecord],
    changedPaths: observedChangedPaths,
    report: reportResult,
    next: reportNext,
  };
}
