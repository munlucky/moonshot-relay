// Parallel plan execution for `moon-relay-kernel next --plan <file>`.
// Runs explicit parallel tracks in isolated physical Git Worktrees without
// upfront allowedPaths guessing, verifies OS Writer exclusion for every worker,
// integrates commits into a dedicated integration worktree, and resolves both
// Git merge conflicts and post-merge integration test failures in a single
// integration session that sees all tracks' changes.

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
import {
  buildPlanDeveloperInstructions,
  buildPlanIntegrationFixPrompt,
  buildPlanParallelWorkerPrompt,
  type PlanIntakeResult,
  type PlanParallelWorkerSummary,
} from './plan-intake.js';
import {
  cleanupExecutionWorkspaces,
  prepareRecoveryIntegrationWorktree,
  prepareStepWorktree,
  snapshotHostWorkerPatch,
} from './workspace/physical-worktree.js';
import { observeWorkspaceIdentity } from './workspace/workspace-identity.js';
import { executeTrustedProof } from './proof/proof-executor.js';
import {
  verifyWriterGroupExited,
  type WriterExclusionVerification,
} from './writer-exclusion.js';
import type { NativeExecutionObservation } from './adapter-dispatch.js';
import { runGit } from '../../shared/git-safe.js';

type KernelControlPlane = Awaited<ReturnType<typeof createKernelControlPlane>>;
type UnknownRecord = Record<string, unknown>;

export interface ParallelTrackRecord {
  trackId: string;
  title: string;
  workspaceRoot: string;
  threadId: string | null;
  turnId: string | null;
  turnStatus: CodexAppServerTurnResult['turnStatus'];
  workerOutput: PlanWorkerOutput | null;
  workerOutputFailureCode: string | null;
  changedPaths: string[];
  resultCommitSha: string | null;
  writerExclusion: WriterExclusionVerification | null;
  appServerExited: boolean;
}

export interface IntegrationResolutionRecord {
  attemptNumber: number;
  conflictKind: 'git-conflict' | 'integration-test-failed';
  threadId: string | null;
  turnId: string | null;
  resumedThread: boolean;
  turnStatus: CodexAppServerTurnResult['turnStatus'];
  workerOutput: PlanWorkerOutput | null;
  writerExclusion: WriterExclusionVerification | null;
  appServerExited: boolean;
}

export interface RunParallelPlanInput {
  controlPlane: KernelControlPlane;
  runId: string;
  projectRoot: string;
  runtimeHome: string;
  intake: PlanIntakeResult;
  directive: UnknownRecord;
  model: string;
  effort: string;
  maxTurns: number;
  turnTimeoutMs: number;
  transportOptions?: CodexAppServerTransportOptions;
  verifyWriterExclusion?: (
    processInfo: CodexAppServerProcessInfo,
  ) => Promise<WriterExclusionVerification> | WriterExclusionVerification;
}

export interface RunParallelPlanOutcome {
  status: 'completed' | 'blocked';
  failureCode: string | null;
  parallelTracks: ParallelTrackRecord[];
  integrationResolutions: IntegrationResolutionRecord[];
  changedPaths: string[];
  report: UnknownRecord | null;
  next: UnknownRecord | null;
}

const asRecord = (value: unknown): UnknownRecord => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {}
);

const runGitChecked = (cwd: string, args: readonly string[], input?: string) => (
  runGit(cwd, args, {
    ...(input !== undefined ? { input } : {}),
    maxBuffer: 64 * 1024 * 1024,
  })
);

const selectIntegrationTestCommandRef = (controlPlane: KernelControlPlane): string | null => {
  const commands = controlPlane.discoverProjectCommands();
  const preferredOrder = ['e2e', 'integration-test', 'unit-test'];
  for (const commandClass of preferredOrder) {
    const found = commands.find((entry) => entry.commandClass === commandClass);
    if (found?.commandRef) return found.commandRef;
  }
  return null;
};

export async function runParallelPlanTracks({
  controlPlane,
  runId,
  projectRoot,
  runtimeHome,
  intake,
  directive,
  model,
  effort,
  maxTurns,
  turnTimeoutMs,
  transportOptions = undefined,
  verifyWriterExclusion = undefined,
}: RunParallelPlanInput): Promise<RunParallelPlanOutcome> {
  const ownerRoot = await realpath(projectRoot);
  const runtimeRoot = await realpath(runtimeHome);
  const run = await controlPlane.getRun(runId);
  const currentStep = controlPlane.getCurrentStep(runId);
  if (!run?.projectId || !run.workspaceId || !currentStep?.stepId) {
    return {
      status: 'blocked',
      failureCode: 'parallel_plan_run_state_missing',
      parallelTracks: [],
      integrationResolutions: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const headRes = runGitChecked(ownerRoot, ['rev-parse', '--verify', 'HEAD']);
  const baseCommit = String(headRes.stdout || '').trim();
  if (headRes.error || headRes.status !== 0 || !/^[a-f\d]{40,64}$/iu.test(baseCommit)) {
    return {
      status: 'blocked',
      failureCode: 'parallel_plan_git_head_unavailable',
      parallelTracks: [],
      integrationResolutions: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }

  const attempt = controlPlane.beginAttempt(runId, {
    stepId: currentStep.stepId,
    provenanceKind: 'owner-session',
    expectedContractRevision: run.contractRevision,
    planRevision: run.planRevision,
    mutationRevision: run.mutationRevision,
  });
  if (!attempt?.attemptId) {
    return {
      status: 'blocked',
      failureCode: 'parallel_plan_attempt_unavailable',
      parallelTracks: [],
      integrationResolutions: [],
      changedPaths: [],
      report: null,
      next: directive,
    };
  }
  const capsuleId = typeof asRecord(directive.executionCapsule).capsuleId === 'string'
    ? String(asRecord(directive.executionCapsule).capsuleId)
    : (typeof attempt.capsuleId === 'string' ? attempt.capsuleId : null);

  const parallelTracks: ParallelTrackRecord[] = [];
  const integrationResolutions: IntegrationResolutionRecord[] = [];
  let shouldRetainWorktrees = false;

  try {
    // 1. Run each parallel track in its own isolated physical Git Worktree.
    const workerResults = await Promise.all(
      intake.units.map(async (unit, index) => {
        const prepared = await prepareStepWorktree({
          repoRoot: ownerRoot,
          baseCommit,
          runtimeHome: runtimeRoot,
          projectId: run.projectId!,
          runId,
          stepId: unit.id,
        });
        const reservationRoot = path.join(runtimeRoot, 'host-writer-reservations', runId, `${attempt.attemptId}-${unit.id}`);
        await mkdir(reservationRoot, { recursive: true, mode: 0o700 });
        const commandEvents: NativeExecutionObservation[] = [];
        const transport = await createCodexAppServerTransport({
          ...transportOptions,
          cwd: prepared.workspaceRoot,
          detachedProcessGroup: true,
        });
        const processInfo = transport.processInfo();
        let turnResult: CodexAppServerTurnResult;
        let appServerExited = false;
        try {
          turnResult = await transport.runTurn({
            cwd: prepared.workspaceRoot,
            prompt: buildPlanParallelWorkerPrompt({
              planText: intake.rawPlan,
              trackIndex: index,
              totalTracks: intake.units.length,
              trackTitle: unit.title,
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
              stepId: unit.id,
              attemptId: `${attempt.attemptId}-${unit.id}`,
              workspaceId: run.workspaceId!,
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

        const parsed = parsePlanWorkerOutput(turnResult.finalMessage);
        const exclusion = verifyWriterExclusion
          ? await verifyWriterExclusion(processInfo)
          : await verifyWriterGroupExited(processInfo);

        let snapshot: Awaited<ReturnType<typeof snapshotHostWorkerPatch>> | null = null;
        if (turnResult.turnStatus === 'completed' && parsed.ok && parsed.output.status === 'ready' && exclusion.verified) {
          snapshot = await snapshotHostWorkerPatch({
            workspaceRoot: prepared.workspaceRoot,
            runtimeHome: runtimeRoot,
            baseCommit,
          });
        }

        const record: ParallelTrackRecord = {
          trackId: unit.id,
          title: unit.title,
          workspaceRoot: prepared.workspaceRoot,
          threadId: turnResult.threadId || null,
          turnId: turnResult.turnId || null,
          turnStatus: turnResult.turnStatus,
          workerOutput: parsed.ok ? parsed.output : null,
          workerOutputFailureCode: parsed.ok ? null : parsed.failureCode,
          changedPaths: snapshot?.changedPaths || [],
          resultCommitSha: snapshot?.resultCommitSha || null,
          writerExclusion: exclusion,
          appServerExited,
        };
        return record;
      }),
    );
    parallelTracks.push(...workerResults);

    for (const track of parallelTracks) {
      if (track.turnStatus !== 'completed') {
        return {
          status: 'blocked',
          failureCode: `parallel_track_${track.trackId}_turn_${track.turnStatus}`,
          parallelTracks,
          integrationResolutions,
          changedPaths: [],
          report: null,
          next: directive,
        };
      }
      if (!track.workerOutput) {
        return {
          status: 'blocked',
          failureCode: track.workerOutputFailureCode || 'parallel_track_report_invalid',
          parallelTracks,
          integrationResolutions,
          changedPaths: [],
          report: null,
          next: directive,
        };
      }
      if (track.workerOutput.status === 'blocked') {
        return {
          status: 'blocked',
          failureCode: track.workerOutput.blocker || 'parallel_track_blocked',
          parallelTracks,
          integrationResolutions,
          changedPaths: [],
          report: null,
          next: directive,
        };
      }
      if (!track.writerExclusion?.verified) {
        return {
          status: 'blocked',
          failureCode: track.writerExclusion?.reason || 'writer_exclusion_unconfirmed',
          parallelTracks,
          integrationResolutions,
          changedPaths: [],
          report: null,
          next: directive,
        };
      }
    }

    const workerSummaries: PlanParallelWorkerSummary[] = parallelTracks.map((track) => ({
      trackId: track.trackId,
      title: track.title,
      summary: track.workerOutput?.summary || '',
      changedPaths: track.changedPaths,
    }));

    // 2. Prepare a clean integration worktree and cherry-pick every track commit.
    const integration = await prepareRecoveryIntegrationWorktree({
      repoRoot: ownerRoot,
      baseCommit,
      runtimeHome: runtimeRoot,
      projectId: run.projectId,
      runId,
    });

    let integrationThreadId: string | null = null;
    let resolutionAttempt = 0;

    const runIntegrationSession = async ({
      conflictKind,
      conflictFiles,
      conflictExcerpt,
      verificationFailure,
    }: {
      conflictKind: 'git-conflict' | 'integration-test-failed';
      conflictFiles: string[];
      conflictExcerpt: string;
      verificationFailure: string | null;
    }): Promise<{ ok: true } | { ok: false; failureCode: string }> => {
      resolutionAttempt += 1;
      if (resolutionAttempt > maxTurns) {
        return { ok: false, failureCode: 'parallel_integration_max_turns_exhausted' };
      }
      const resumedThread = Boolean(integrationThreadId);
      const reservationRoot = path.join(
        runtimeRoot,
        'host-writer-reservations',
        runId,
        `${attempt.attemptId}-integrate-${resolutionAttempt}`,
      );
      await mkdir(reservationRoot, { recursive: true, mode: 0o700 });

      const transport = await createCodexAppServerTransport({
        ...transportOptions,
        cwd: integration.workspaceRoot,
        detachedProcessGroup: true,
      });
      const processInfo = transport.processInfo();
      let turnResult: CodexAppServerTurnResult;
      let appServerExited = false;
      try {
        turnResult = await transport.runTurn({
          cwd: integration.workspaceRoot,
          prompt: buildPlanIntegrationFixPrompt({
            planText: intake.rawPlan,
            acceptance: intake.acceptance,
            context: {
              conflictKind,
              workerSummaries,
              conflictFiles,
              conflictExcerpt,
              verificationFailure,
            },
          }),
          developerInstructions: buildPlanDeveloperInstructions(),
          model,
          effort,
          timeoutMs: turnTimeoutMs,
          outputSchema: CODEX_PLAN_WORKER_OUTPUT_SCHEMA,
          executionOwner: {
            runId,
            stepId: `${currentStep.stepId}-integration`,
            attemptId: `${attempt.attemptId}-integrate-${resolutionAttempt}`,
            workspaceId: run.workspaceId!,
          },
          onNativeExecution: () => {},
          writableWorker: { reservationRoot },
          ephemeral: false,
          ...(resumedThread && integrationThreadId ? { resumeThreadId: integrationThreadId } : {}),
        });
      } finally {
        const closeResult = await transport.close().catch(() => ({ appServerExited: false }));
        appServerExited = closeResult.appServerExited;
      }

      if (turnResult.threadId) integrationThreadId = turnResult.threadId;
      const parsed = parsePlanWorkerOutput(turnResult.finalMessage);
      const exclusion = verifyWriterExclusion
        ? await verifyWriterExclusion(processInfo)
        : await verifyWriterGroupExited(processInfo);

      integrationResolutions.push({
        attemptNumber: resolutionAttempt,
        conflictKind,
        threadId: turnResult.threadId || integrationThreadId,
        turnId: turnResult.turnId || null,
        resumedThread,
        turnStatus: turnResult.turnStatus,
        workerOutput: parsed.ok ? parsed.output : null,
        writerExclusion: exclusion,
        appServerExited,
      });

      if (turnResult.turnStatus !== 'completed') {
        return { ok: false, failureCode: `parallel_integration_turn_${turnResult.turnStatus}` };
      }
      if (!parsed.ok) {
        return { ok: false, failureCode: parsed.failureCode };
      }
      if (parsed.output.status === 'blocked') {
        return { ok: false, failureCode: parsed.output.blocker || 'parallel_integration_blocked' };
      }
      if (!exclusion.verified) {
        return { ok: false, failureCode: exclusion.reason || 'writer_exclusion_unconfirmed' };
      }
      return { ok: true };
    };

    for (const track of parallelTracks) {
      if (!track.resultCommitSha) continue;
      const pick = runGitChecked(integration.workspaceRoot, ['cherry-pick', '--no-commit', track.resultCommitSha]);
      if (pick.status !== 0) {
        // Resolve text merge conflicts in the integration worktree instead of aborting.
        for (;;) {
          const unmergedRes = runGitChecked(integration.workspaceRoot, ['diff', '--name-only', '--diff-filter=U']);
          const conflictFiles = String(unmergedRes.stdout || '').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
          const diffExcerpt = String(runGitChecked(integration.workspaceRoot, ['diff']).stdout || '');
          const resolved = await runIntegrationSession({
            conflictKind: 'git-conflict',
            conflictFiles,
            conflictExcerpt: diffExcerpt,
            verificationFailure: String(pick.stderr || pick.stdout || 'git cherry-pick conflict').trim(),
          });
          if (!resolved.ok) {
            shouldRetainWorktrees = true;
            return {
              status: 'blocked',
              failureCode: resolved.failureCode,
              parallelTracks,
              integrationResolutions,
              changedPaths: [],
              report: null,
              next: directive,
            };
          }
          runGitChecked(integration.workspaceRoot, ['add', '--all']);
          const remainingUnmerged = String(
            runGitChecked(integration.workspaceRoot, ['diff', '--name-only', '--diff-filter=U']).stdout || '',
          ).trim();
          const markerCheck = runGitChecked(integration.workspaceRoot, ['diff', '--cached', '--check']);
          if (!remainingUnmerged && markerCheck.status === 0) break;
        }
      }
    }

    // 3. Verify integrated code inside integrationWorkspace before touching Owner.
    const integrationCommandRef = selectIntegrationTestCommandRef(controlPlane);
    if (integrationCommandRef) {
      for (;;) {
        const proof = executeTrustedProof({
          projectRoot: integration.workspaceRoot,
          commandRef: integrationCommandRef,
          evidenceDir: path.join(runtimeRoot, 'evidence', run.projectId, runId, 'parallel-integration'),
        });
        if (proof.status === 'passed') break;
        const failureText = [
          `command=${integrationCommandRef}`,
          `exitCode=${proof.exitCode ?? 'unknown'}`,
          proof.errorSummary ? `error=${proof.errorSummary}` : null,
          proof.evidenceRef ? `evidence=${proof.evidenceRef}` : null,
        ].filter(Boolean).join('\n');
        const resolved = await runIntegrationSession({
          conflictKind: 'integration-test-failed',
          conflictFiles: [],
          conflictExcerpt: '',
          verificationFailure: failureText,
        });
        if (!resolved.ok) {
          shouldRetainWorktrees = true;
          return {
            status: 'blocked',
            failureCode: resolved.failureCode,
            parallelTracks,
            integrationResolutions,
            changedPaths: [],
            report: null,
            next: directive,
          };
        }
      }
    }

    // 4. Snapshot the verified integration diff and materialize cleanly onto Owner.
    const integratedSnapshot = await snapshotHostWorkerPatch({
      workspaceRoot: integration.workspaceRoot,
      runtimeHome: runtimeRoot,
      baseCommit,
    });
    if (integratedSnapshot.patch) {
      const check = runGitChecked(ownerRoot, ['apply', '--check', '--binary', '-'], integratedSnapshot.patch);
      if (check.error || check.status !== 0) {
        shouldRetainWorktrees = true;
        return {
          status: 'blocked',
          failureCode: 'parallel_integration_owner_apply_check_failed',
          parallelTracks,
          integrationResolutions,
          changedPaths: integratedSnapshot.changedPaths,
          report: null,
          next: directive,
        };
      }
      const apply = runGitChecked(ownerRoot, ['apply', '--binary', '-'], integratedSnapshot.patch);
      if (apply.error || apply.status !== 0) {
        shouldRetainWorktrees = true;
        return {
          status: 'blocked',
          failureCode: 'parallel_integration_owner_apply_failed',
          parallelTracks,
          integrationResolutions,
          changedPaths: integratedSnapshot.changedPaths,
          report: null,
          next: directive,
        };
      }
    }

    const preReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const summaryText = [
      ...workerSummaries.map((w) => `[${w.trackId}] ${w.summary}`),
      ...(integrationResolutions.length > 0
        ? [`[integration] Resolved ${integrationResolutions.length} integration issue(s).`]
        : []),
    ].join(' ');

    const reportResult = asRecord(await controlPlane.report(runId, {
      summary: summaryText || 'Completed parallel tracks and integration verification.',
      stepId: currentStep.stepId,
      attemptId: attempt.attemptId,
      ...(capsuleId ? { capsuleId } : {}),
      planRevision: run.planRevision,
    }));
    const postReportObs = observeWorkspaceIdentity({ projectRoot: ownerRoot });
    const reportNext = asRecord(reportResult.next);
    const reportNextAction = asRecord(reportNext.action);

    if (postReportObs.identity !== preReportObs.identity) {
      return {
        status: 'blocked',
        failureCode: 'workspace_drifted_during_verification',
        parallelTracks,
        integrationResolutions,
        changedPaths: integratedSnapshot.changedPaths,
        report: reportResult,
        next: reportNext,
      };
    }

    const completed = reportResult.status === 'completed' || reportNextAction.type === 'done';
    return {
      status: completed ? 'completed' : 'blocked',
      failureCode: completed
        ? null
        : String(reportResult.blockedReason || reportResult.errorCode || reportResult.status || 'parallel_report_unsettled'),
      parallelTracks,
      integrationResolutions,
      changedPaths: integratedSnapshot.changedPaths,
      report: reportResult,
      next: reportNext,
    };
  } finally {
    await cleanupExecutionWorkspaces({
      runtimeHome: runtimeRoot,
      projectId: run.projectId,
      runId,
      repoRoot: ownerRoot,
      retain: shouldRetainWorktrees,
    }).catch(() => undefined);
  }
}
