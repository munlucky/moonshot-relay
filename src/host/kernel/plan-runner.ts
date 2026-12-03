// Foreground CLI Host runner for `moon-relay-kernel next --plan <file>`.
// Owns plan intake, Run binding/revision, writable Codex App Server turns,
// OS Writer exclusion before verification, attributed Kernel report settlement,
// automatic same-thread `fix` continuation via `thread/resume`, and
// requirement-by-requirement final output.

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
  buildPlanFixPrompt,
  buildPlanInitialPrompt,
  buildPlanSequentialStepPrompt,
  parsePlanToTaskContract,
  type PlanFixContext,
  type PlanIntakeResult,
  type PlanSequentialHandoff,
  type PlanTaskContractInput,
} from './plan-intake.js';
import {
  runParallelPlanTracks,
  type IntegrationResolutionRecord,
  type ParallelTrackRecord,
} from './plan-parallel-runner.js';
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

export interface PlanRequirementOutcome {
  id: string;
  statement: string;
  status: 'verified' | 'failed' | 'unverified';
  commandRef: string | null;
  evidenceDigest: string | null;
  observed: string | null;
}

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
  maxTurns?: number;
  turnTimeoutMs?: number;
  transportOptions?: CodexAppServerTransportOptions;
  taskContractOverride?: Partial<PlanTaskContractInput>;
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
  objective: string;
  acceptance: string[];
  requirements: PlanRequirementOutcome[];
  threadId: string | null;
  turns: PlanRunnerTurnRecord[];
  parallelTracks?: ParallelTrackRecord[];
  integrationResolutions?: IntegrationResolutionRecord[];
  changedPaths: string[];
  report: UnknownRecord | null;
  next: UnknownRecord | null;
}

const DEFAULT_MAX_TURNS = 6;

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
    throw createFinalizationIncompleteError(invocation);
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

const buildRequirementOutcomes = async (
  controlPlane: KernelControlPlane,
  runId: string,
): Promise<PlanRequirementOutcome[]> => {
  const snapshot = asRecord(await controlPlane.status(runId));
  const run = asRecord(snapshot.run);
  const contract = asRecord(run.taskContract);
  const acceptanceItems = asRecords(contract.acceptance);
  const trust = asRecord(snapshot.trustAuthority);
  const evidence = asRecord(trust.evidence);
  const hardEvidence = asRecords(evidence.hard);
  const requirements = asRecords(trust.requirements);

  return acceptanceItems.map((item, index) => {
    const id = typeof item.id === 'string' && item.id ? item.id : `AC-${index + 1}`;
    const statement = typeof item.statement === 'string' ? item.statement : String(item.acceptance || '');
    const boundReqs = requirements.filter((req) => (
      Array.isArray(req.acceptanceIds) && req.acceptanceIds.map(String).includes(id)
    ));
    const boundHard = hardEvidence.filter((ev) => (
      (Array.isArray(ev.acceptanceCoverage) && ev.acceptanceCoverage.map(String).includes(id))
      || boundReqs.some((req) => String(req.obligationId) === String(ev.obligationId))
    ));
    const freshPass = boundHard.find((ev) => (
      ev.status === 'passed' && asRecord(ev.freshness).status === 'fresh'
    ));
    if (freshPass) {
      return {
        id,
        statement,
        status: 'verified' as const,
        commandRef: typeof freshPass.commandRef === 'string' ? freshPass.commandRef : null,
        evidenceDigest: typeof freshPass.evidenceDigest === 'string' ? freshPass.evidenceDigest : null,
        observed: 'passed',
      };
    }
    const failed = boundHard.find((ev) => ev.status === 'failed');
    if (failed) {
      return {
        id,
        statement,
        status: 'failed' as const,
        commandRef: typeof failed.commandRef === 'string' ? failed.commandRef : null,
        evidenceDigest: typeof failed.evidenceDigest === 'string' ? failed.evidenceDigest : null,
        observed: 'failed',
      };
    }
    return {
      id,
      statement,
      status: 'unverified' as const,
      commandRef: null,
      evidenceDigest: null,
      observed: 'unverified',
    };
  });
};

const buildFixContextFromReport = ({
  attemptNumber,
  reportResult,
  requirements,
}: {
  attemptNumber: number;
  reportResult: UnknownRecord;
  requirements: readonly PlanRequirementOutcome[];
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
    .filter((req) => req.status !== 'verified')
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
  maxTurns = DEFAULT_MAX_TURNS,
  turnTimeoutMs = 600_000,
  transportOptions = undefined,
  taskContractOverride = undefined,
  verifyWriterExclusion = undefined,
}: RunKernelPlanInput): Promise<RunKernelPlanResult> {
  const intake = parsePlanToTaskContract(planText);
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

  const { model, effort } = resolvePlanModelAndEffort({
    controlPlane,
    runId,
    explicitModel,
    explicitEffort,
  });

  if (intake.executionMode === 'parallel') {
    const initialAction = asRecord(initialDirective.action);
    if (initialAction.type === 'done') {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
        executionMode: 'parallel',
        runId,
        status: 'completed',
        failureCode: null,
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: null,
        turns: [],
        parallelTracks: [],
        integrationResolutions: [],
        changedPaths: [],
        report: null,
        next: initialDirective,
      };
    }
    const parallelOutcome = await runParallelPlanTracks({
      controlPlane,
      runId,
      projectRoot: ownerRoot,
      runtimeHome: runtimeRoot,
      intake,
      directive: initialDirective,
      model,
      effort,
      maxTurns: turnLimit,
      turnTimeoutMs,
      ...(transportOptions ? { transportOptions } : {}),
      ...(verifyWriterExclusion ? { verifyWriterExclusion } : {}),
    });
    const requirements = await buildRequirementOutcomes(controlPlane, runId);
    return {
      schemaVersion: 1,
      mode: 'plan-host',
      executionMode: 'parallel',
      runId,
      status: parallelOutcome.status,
      failureCode: parallelOutcome.failureCode,
      objective: intake.objective,
      acceptance: intake.acceptance,
      requirements,
      threadId: null,
      turns: [],
      parallelTracks: parallelOutcome.parallelTracks,
      integrationResolutions: parallelOutcome.integrationResolutions,
      changedPaths: parallelOutcome.changedPaths,
      report: parallelOutcome.report,
      next: parallelOutcome.next,
    };
  }

  const turns: PlanRunnerTurnRecord[] = [];
  const settledAttempts = new Set<string>();
  let directive = initialDirective;
  let activeThreadId: string | null = null;
  let activeStepIdForThread: string | null = null;
  let fixContext: PlanFixContext | null = null;
  let latestChangedPaths: string[] = [];
  let latestReport: UnknownRecord | null = null;

  // For explicit sequential plans, execute each non-final step in a fresh
  // thread with a deterministic handoff before running the final step + Kernel settlement.
  const sequentialHandoff: PlanSequentialHandoff = { completedSteps: [] };
  if (intake.executionMode === 'sequential' && intake.units.length >= 2) {
    const run = await controlPlane.getRun(runId);
    const currentStep = controlPlane.getCurrentStep(runId);
    if (!run?.workspaceId || !currentStep?.stepId) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
        executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: 'plan_run_step_unavailable',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: null,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    for (let stepIndex = 0; stepIndex < intake.units.length - 1; stepIndex += 1) {
      const unit = intake.units[stepIndex]!;
      const stepAttemptId = `${currentStep.stepId}-${unit.id}`;
      const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, stepAttemptId);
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
          prompt: buildPlanSequentialStepPrompt({
            planText: intake.rawPlan,
            stepIndex,
            totalSteps: intake.units.length,
            stepTitle: unit.title,
            acceptance: intake.acceptance,
            constraints: intake.constraints,
            nonGoals: intake.nonGoals,
            handoff: sequentialHandoff,
          }),
          developerInstructions: buildPlanDeveloperInstructions(),
          model,
          effort,
          timeoutMs: turnTimeoutMs,
          outputSchema: CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
          executionOwner: {
            runId,
            stepId: unit.id,
            attemptId: stepAttemptId,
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
      const exclusion = (turnResult.turnStatus === 'completed' && parsedOutput.ok && parsedOutput.output.status === 'ready')
        ? (verifyWriterExclusion ? await verifyWriterExclusion(processInfo) : await verifyWriterGroupExited(processInfo))
        : null;
      const obs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
      const stepChangedPaths = Array.isArray(obs.changedPaths) ? [...obs.changedPaths].sort() : [];
      latestChangedPaths = stepChangedPaths;

      const stepRecord: PlanRunnerTurnRecord = {
        attemptNumber: turns.length + 1,
        stepId: unit.id,
        attemptId: stepAttemptId,
        capsuleId: null,
        threadId: turnResult.threadId || null,
        turnId: turnResult.turnId || null,
        resumedThread: false,
        turnStatus: turnResult.turnStatus,
        workerOutput: parsedOutput.ok ? parsedOutput.output : null,
        workerOutputFailureCode: parsedOutput.ok ? null : parsedOutput.failureCode,
        changedPaths: stepChangedPaths,
        commandEventCount: commandEvents.length,
        processInfo,
        appServerExited,
        writerExclusion: exclusion,
        reportStatus: null,
        reportSettledCount: 0,
      };
      turns.push(stepRecord);

      if (turnResult.turnStatus !== 'completed' || !parsedOutput.ok || parsedOutput.output.status === 'blocked' || !exclusion?.verified) {
        const requirements = await buildRequirementOutcomes(controlPlane, runId);
        return {
          schemaVersion: 1,
          mode: 'plan-host',
          executionMode: intake.executionMode,
          runId,
          status: 'blocked',
          failureCode: turnResult.turnStatus !== 'completed'
            ? `plan_turn_${turnResult.turnStatus}`
            : !parsedOutput.ok
              ? parsedOutput.failureCode
              : parsedOutput.output.status === 'blocked'
                ? (parsedOutput.output.blocker || 'worker_reported_blocked')
                : (exclusion?.reason || 'writer_exclusion_unconfirmed'),
          objective: intake.objective,
          acceptance: intake.acceptance,
          requirements,
          threadId: stepRecord.threadId,
          turns,
          changedPaths: latestChangedPaths,
          report: latestReport,
          next: directive,
        };
      }

      sequentialHandoff.completedSteps.push({
        stepId: unit.id,
        title: unit.title,
        summary: parsedOutput.output.summary,
        changedPaths: stepChangedPaths,
      });
    }
  }

  for (let attemptNumber = 1; attemptNumber <= turnLimit; attemptNumber += 1) {
    const action = asRecord(directive.action);
    if (action.type === 'done') {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'completed',
        failureCode: null,
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    if (action.type !== 'implement' && action.type !== 'fix') {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: String(directive.blockedReason || action.reason || 'plan_action_not_executable'),
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    const run = await controlPlane.getRun(runId);
    const currentStep = controlPlane.getCurrentStep(runId);
    if (!run?.workspaceId || (!currentStep?.stepId && action.type !== 'fix')) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: 'plan_run_step_unavailable',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    if (attemptNumber > 1 && currentStep?.stepId && controlPlane.detectStepStagnation(runId, { stepId: currentStep.stepId }).stagnant) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: 'plan_step_stagnant',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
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
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: 'plan_attempt_unavailable',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    const effectiveStepId: string = currentStep?.stepId || activeStepIdForThread || 'goal-fix';
    const effectiveAttemptId = attempt?.attemptId || `goal-fix-attempt-${attemptNumber}`;
    const capsuleId = typeof asRecord(directive.executionCapsule).capsuleId === 'string'
      ? String(asRecord(directive.executionCapsule).capsuleId)
      : (typeof attempt?.capsuleId === 'string' ? attempt.capsuleId : null);

    const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, effectiveAttemptId);
    await mkdir(reservationRoot, { recursive: true, mode: 0o700 });

    const shouldResumeSameThread = Boolean(
      activeThreadId && fixContext && (activeStepIdForThread === effectiveStepId || !currentStep?.stepId),
    );
    const prompt = shouldResumeSameThread && fixContext
      ? buildPlanFixPrompt(fixContext)
      : intake.executionMode === 'sequential' && intake.units.length >= 2
        ? buildPlanSequentialStepPrompt({
            planText: intake.rawPlan,
            stepIndex: intake.units.length - 1,
            totalSteps: intake.units.length,
            stepTitle: intake.units[intake.units.length - 1]!.title,
            acceptance: intake.acceptance,
            constraints: intake.constraints,
            nonGoals: intake.nonGoals,
            handoff: sequentialHandoff,
          })
        : buildPlanInitialPrompt({
            planText: intake.rawPlan,
            acceptance: intake.acceptance,
            constraints: intake.constraints,
            nonGoals: intake.nonGoals,
          });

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
        ...(shouldResumeSameThread && activeThreadId ? { resumeThreadId: activeThreadId } : {}),
      });
    } finally {
      const closeResult = await transport.close().catch(() => ({ appServerExited: false }));
      appServerExited = closeResult.appServerExited;
    }

    if (turnResult.threadId) {
      activeThreadId = turnResult.threadId;
      activeStepIdForThread = effectiveStepId;
    }

    const parsedOutput = parsePlanWorkerOutput(turnResult.finalMessage);
    const turnRecord: PlanRunnerTurnRecord = {
      attemptNumber,
      stepId: effectiveStepId,
      attemptId: effectiveAttemptId,
      capsuleId,
      threadId: turnResult.threadId || activeThreadId,
      turnId: turnResult.turnId || null,
      resumedThread: shouldResumeSameThread,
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
    turns.push(turnRecord);

    if (turnResult.turnStatus !== 'completed') {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: `plan_turn_${turnResult.turnStatus}`,
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    if (!parsedOutput.ok) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: parsedOutput.failureCode,
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    if (parsedOutput.output.status === 'blocked') {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: parsedOutput.output.blocker || 'worker_reported_blocked',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    const exclusion = verifyWriterExclusion
      ? await verifyWriterExclusion(processInfo)
      : await verifyWriterGroupExited(processInfo);
    turnRecord.writerExclusion = exclusion;
    if (!exclusion.verified) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: exclusion.reason || 'writer_exclusion_unconfirmed',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: latestReport,
        next: directive,
      };
    }

    const preReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const observedChangedPaths = Array.isArray(preReportObs.changedPaths)
      ? [...preReportObs.changedPaths].sort()
      : [];
    turnRecord.changedPaths = observedChangedPaths;
    latestChangedPaths = observedChangedPaths;

    let reportResult: UnknownRecord = {};
    if (!settledAttempts.has(effectiveAttemptId)) {
      settledAttempts.add(effectiveAttemptId);
      reportResult = asRecord(await controlPlane.report(runId, {
        summary: parsedOutput.output.summary,
        ...(currentStep?.stepId ? { stepId: currentStep.stepId } : {}),
        ...(attempt?.attemptId ? { attemptId: attempt.attemptId } : {}),
        ...(capsuleId ? { capsuleId } : {}),
        planRevision: run.planRevision,
      }));
      turnRecord.reportSettledCount += 1;
      turnRecord.reportStatus = typeof reportResult.status === 'string' ? reportResult.status : null;
    }
    latestReport = reportResult;

    const postReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const reportNext = asRecord(reportResult.next);
    const reportNextAction = asRecord(reportNext.action);
    const executedEntries = asRecords(reportResult.executed);
    const driftedDuringVerification = postReportObs.identity !== preReportObs.identity
      || executedEntries.some((entry) => entry.workspaceMutatedByProof === true);

    if (driftedDuringVerification) {
      const requirements = await buildRequirementOutcomes(controlPlane, runId);
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'blocked',
        failureCode: 'workspace_drifted_during_verification',
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: reportResult,
        next: reportNext,
      };
    }

    const requirements = await buildRequirementOutcomes(controlPlane, runId);
    if (reportResult.status === 'completed' || reportNextAction.type === 'done') {
      return {
        schemaVersion: 1,
        mode: 'plan-host',
    executionMode: intake.executionMode,
        runId,
        status: 'completed',
        failureCode: null,
        objective: intake.objective,
        acceptance: intake.acceptance,
        requirements,
        threadId: activeThreadId,
        turns,
        changedPaths: latestChangedPaths,
        report: reportResult,
        next: reportNext,
      };
    }

    if (reportNextAction.type === 'fix' || reportResult.status === 'evidence-failed') {
      fixContext = buildFixContextFromReport({
        attemptNumber,
        reportResult,
        requirements,
      });
      directive = reportNext;
      continue;
    }

    if (reportNextAction.type === 'implement') {
      // Advancing to a new work-loop unit starts a fresh thread.
      activeThreadId = null;
      activeStepIdForThread = null;
      fixContext = null;
      directive = reportNext;
      continue;
    }

    return {
      schemaVersion: 1,
      mode: 'plan-host',
    executionMode: intake.executionMode,
      runId,
      status: 'blocked',
      failureCode: String(reportResult.blockedReason || reportResult.errorCode || reportResult.status || 'plan_report_unsettled'),
      objective: intake.objective,
      acceptance: intake.acceptance,
      requirements,
      threadId: activeThreadId,
      turns,
      changedPaths: latestChangedPaths,
      report: reportResult,
      next: reportNext,
    };
  }

  const requirements = await buildRequirementOutcomes(controlPlane, runId);
  return {
    schemaVersion: 1,
    mode: 'plan-host',
    executionMode: intake.executionMode,
    runId,
    status: 'blocked',
    failureCode: 'plan_max_turns_exhausted',
    objective: intake.objective,
    acceptance: intake.acceptance,
    requirements,
    threadId: activeThreadId,
    turns,
    changedPaths: latestChangedPaths,
    report: latestReport,
    next: directive,
  };
}
