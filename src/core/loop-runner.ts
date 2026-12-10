import crypto from 'node:crypto';
import path from 'node:path';
import {
  createDefaultBudgetPolicy,
  createDefaultRetryPolicy,
  createDefaultSessionTransitionPolicy,
  type BudgetPolicy,
  type ConditionalNote,
  type RetryPolicy,
  type SessionTransitionPolicy,
  type VerificationCheckSummary,
} from '../contracts/policy.js';
import { normalizeTaskContract, type SliceDefinition, type TaskContract } from '../contracts/task-contract.js';
import type { WorkerAdapter, WorkerExecutionError, WorkerSignal, WorkerUsage } from '../contracts/worker-contract.js';
import {
  requireContract,
  type AgentKind,
  type DecisionCallRole,
  type InvocationKind,
  type RoleModelConfig,
  type RunRecord,
  type RunSnapshot,
  type RunStatus,
  type RunStore,
} from '../storage/run-store.js';
import {
  createRunWorktree,
  landCommitToTargetBranch,
  openRunWorktree,
  resolveCurrentBranchName,
  type RunWorktreeHandle,
} from '../workspace/run-worktree.js';
import { ShellFactCollector, type FactCollector } from './fact-collector.js';
import {
  getAllowedJevActions,
  type InvestigationRunner,
  type JevDecision,
  type JevJudge,
} from './jev-judge.js';
import { ModelGateway } from './model-gateway.js';
import { renderRunContext, renderRuntimeCallMetaSection, type RunContext } from './run-context.js';

export interface LoopRunnerOptions {
  store: RunStore;
  adapter: WorkerAdapter;
  jevJudge: JevJudge;
  investigationRunner?: InvestigationRunner;
  factCollector?: FactCollector;
  logsRoot?: string;
  budget?: Partial<BudgetPolicy>;
  retryPolicy?: RetryPolicy;
  sessionTransitionPolicy?: SessionTransitionPolicy;
}

export interface StartRunInput {
  runId?: string;
  repoRoot: string;
  contract?: TaskContract | null;
  contractDir?: string | null;
  requestText?: string | null;
  requestSource?: string | null;
  prepareBeforeExecution?: boolean;
  worktreesRoot?: string;
  baseRef?: string;
  targetBranch?: string | null;
  landToTargetBranch?: boolean;
  agent?: AgentKind;
  model?: string;
  effort?: string;
  roleModels?: RoleModelConfig | null;
  signal?: AbortSignal;
  stopAfterWorkerTurns?: number;
}

export interface ResumeRunInput {
  runId: string;
  clarificationAnswer?: string | null;
  confirmSettled?: boolean;
  landToTargetBranch?: boolean;
  agent?: AgentKind;
  model?: string;
  effort?: string;
  roleModels?: RoleModelConfig | null;
  signal?: AbortSignal;
  stopAfterWorkerTurns?: number;
}

export interface LoopRunResult {
  runId: string;
  status: RunStatus;
  haltReason: string | null;
  finalCommitSha: string | null;
  landed: boolean;
  verifiedCheckpointSha: string | null;
  workerTurnsExecuted: number;
  lastJevDecision: JevDecision | null;
  snapshot: RunSnapshot;
}

interface PendingJevRequest {
  trigger: string;
  slice: SliceDefinition | null;
  /**
   * The attempt whose observed facts this request carries. Jev's decision is recorded
   * against it, so the ledger link stays usable as the fact source on later resumes.
   * The current tree is reported separately through `attemptCommitSha`.
   */
  attemptId: string | null;
  attemptCommitSha: string | null;
  changedPaths: string[];
  mutatedPaths: string[];
  verificationChecks: VerificationCheckSummary[];
  executionError: WorkerExecutionError | null;
  workerSignal: WorkerSignal | null;
  rawWorkerMessage: string | null;
  contextTokens: number | null;
  independentBoundary?: boolean;
  parentCallId?: string | null;
  role?: 'jev' | 'advisor';
  advisorQuestion?: string | null;
  directive: string;
}

const hasAdvisorConfigured = (roleModels: RoleModelConfig | null | undefined): boolean => Boolean(
  roleModels?.advisorModel?.trim() || roleModels?.advisorEffort?.trim(),
);

const mergeRoleModels = (
  base: RoleModelConfig | null | undefined,
  override: RoleModelConfig | null | undefined,
): RoleModelConfig | null => {
  if (!base && !override) return null;
  const merged: RoleModelConfig = {
    ...(base ?? {}),
    ...(override ?? {}),
  };
  const hasAny = Object.values(merged).some((v) => typeof v === 'string' && v.trim().length > 0);
  return hasAny ? merged : null;
};

const resolveRoleModelConfig = (
  run: Pick<RunRecord, 'model' | 'effort' | 'roleModels'>,
  role: 'worker' | 'jev' | 'advisor',
  fallbackModel: string | null | undefined,
  fallbackEffort: string | null | undefined,
): { model: string | null; effort: string | null } => {
  const baseModel = fallbackModel ?? run.model ?? null;
  const baseEffort = fallbackEffort ?? run.effort ?? null;
  const rm = run.roleModels;
  if (role === 'worker') {
    return {
      model: rm?.workerModel?.trim() || baseModel,
      effort: rm?.workerEffort?.trim() || baseEffort,
    };
  }
  if (role === 'advisor') {
    return {
      model: rm?.advisorModel?.trim() || rm?.jevModel?.trim() || baseModel,
      effort: rm?.advisorEffort?.trim() || rm?.jevEffort?.trim() || baseEffort,
    };
  }
  return {
    model: rm?.jevModel?.trim() || baseModel,
    effort: rm?.jevEffort?.trim() || baseEffort,
  };
};

const completedSliceIdsOf = (snapshot: RunSnapshot): string[] => (
  snapshot.slices.filter((s) => s.status === 'completed').map((s) => s.sliceId)
);

const findSlice = (contract: TaskContract, sliceId: string | null): SliceDefinition | null => (
  sliceId ? (contract.slices.find((s) => s.sliceId === sliceId) ?? null) : null
);

const nextSliceAfter = (contract: TaskContract, sliceId: string): SliceDefinition | null => {
  const index = contract.slices.findIndex((s) => s.sliceId === sliceId);
  if (index < 0 || index + 1 >= contract.slices.length) return null;
  return contract.slices[index + 1] ?? null;
};

const specsEqual = (
  a: readonly { command: string; timeoutMs: number }[],
  b: readonly { command: string; timeoutMs: number }[],
): boolean => (
  a.length === b.length
  && a.every((spec, idx) => spec.command === b[idx]?.command && spec.timeoutMs === b[idx]?.timeoutMs)
);

const computeContractChars = (contract: TaskContract | null | undefined): number | null => {
  if (!contract) return null;
  return (contract.sotMarkdown?.length ?? 0) + (contract.execPlanMarkdown?.length ?? 0);
};

const toCheckSummaries = (
  checks: readonly {
    command: string;
    exitCode: number | null;
    timedOut: boolean;
    passed: boolean;
    durationMs?: number;
    stdoutExcerpt: string;
    stderrExcerpt: string;
    stdoutLogPath?: string | null;
    stderrLogPath?: string | null;
    stdoutFileTruncated?: boolean;
    stderrFileTruncated?: boolean;
    logPersistError?: string | null;
  }[],
): VerificationCheckSummary[] => checks.map((c) => ({
  command: c.command,
  exitCode: c.exitCode,
  timedOut: c.timedOut,
  passed: c.passed,
  ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
  stdoutExcerpt: c.stdoutExcerpt,
  stderrExcerpt: c.stderrExcerpt,
  ...(c.stdoutLogPath !== undefined ? { stdoutLogPath: c.stdoutLogPath } : {}),
  ...(c.stderrLogPath !== undefined ? { stderrLogPath: c.stderrLogPath } : {}),
  ...(c.stdoutFileTruncated !== undefined ? { stdoutFileTruncated: c.stdoutFileTruncated } : {}),
  ...(c.stderrFileTruncated !== undefined ? { stderrFileTruncated: c.stderrFileTruncated } : {}),
  ...(c.logPersistError !== undefined ? { logPersistError: c.logPersistError } : {}),
}));

/**
 * The one rendering of an answered question for Jev input, used by every resume path so the
 * exchange reads the same whether the answer just arrived or a later halt intervened.
 */
const clarificationFactFrom = (
  record: { questionText: string; answerText: string | null } | null,
): string[] | null => {
  if (!record || record.answerText === null) return null;
  return [
    'Clarification resolved:',
    `Question asked to user: ${record.questionText}`,
    `User answer: ${record.answerText}`,
  ];
};

const MAX_REPORTED_DIRTY_PATHS = 10;

/**
 * Landing precondition: the tree about to be squashed must be the tree recorded as the
 * slice checkpoint (verification passed, or explicitly skipped per contract).
 * Returns the observed blocking fact, or null when the landing tree is proven.
 */
const observeLandingPrecondition = (
  worktree: RunWorktreeHandle,
  verifiedCheckpointSha: string | null,
): string | null => {
  if (!verifiedCheckpointSha) {
    return 'completion_checkpoint_missing';
  }
  const dirtyPaths = worktree.getStatusChangedPaths();
  if (dirtyPaths.length > 0) {
    return `completion_worktree_dirty:${dirtyPaths.slice(0, MAX_REPORTED_DIRTY_PATHS).join(',')}`;
  }
  const checkpointTree = worktree.getTreeSha(verifiedCheckpointSha);
  const headTree = worktree.getTreeSha('HEAD');
  if (headTree !== checkpointTree) {
    return `completion_tree_mismatch:expected=${checkpointTree},actual=${headTree}`;
  }
  return null;
};

export class LoopRunner {
  private readonly store: RunStore;
  private readonly adapter: WorkerAdapter;
  private readonly jevJudge: JevJudge;
  private readonly investigationRunner: InvestigationRunner | null;
  private readonly factCollector: FactCollector;
  private readonly logsRoot: string;
  private readonly gateway: ModelGateway;
  private readonly retryPolicy: RetryPolicy;
  private readonly sessionTransitionPolicy: SessionTransitionPolicy;
  private currentInvocationId: string | null = null;

  constructor(options: LoopRunnerOptions) {
    this.store = options.store;
    this.adapter = options.adapter;
    this.jevJudge = options.jevJudge;
    this.investigationRunner = options.investigationRunner ?? null;
    this.factCollector = options.factCollector ?? new ShellFactCollector();
    this.logsRoot = options.logsRoot ?? path.join(path.dirname(options.store.dbPath), 'logs');
    this.gateway = new ModelGateway({
      store: options.store,
      budget: createDefaultBudgetPolicy(options.budget),
    });
    this.retryPolicy = options.retryPolicy ?? createDefaultRetryPolicy(0);
    this.sessionTransitionPolicy = options.sessionTransitionPolicy ?? createDefaultSessionTransitionPolicy();
  }

  private async runWithInvocation<T>(
    runId: string,
    kind: InvocationKind,
    fn: (invocationId: string) => Promise<T>,
  ): Promise<T> {
    const invocationId = `${runId}-invoc-${crypto.randomUUID().slice(0, 8)}`;
    this.store.startInvocation({
      invocationId,
      runId,
      kind,
      windowMaxCalls: this.gateway.budget.maxTotalModelCalls,
    });
    const prevInvocationId = this.currentInvocationId;
    this.currentInvocationId = invocationId;
    let uncaughtError: string | null = null;
    try {
      return await fn(invocationId);
    } catch (error) {
      uncaughtError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.currentInvocationId = prevInvocationId;
      const latest = this.store.getRunSnapshot(runId);
      if (latest) {
        const latestRun = latest.run;
        const invocationAttempts = latest.attempts.filter((a) => a.invocationId === invocationId);
        const lastAttemptErr = [...invocationAttempts]
          .reverse()
          .find((a) => a.facts.executionError !== null)?.facts.executionError;
        const invocationCalls = this.store.listDecisionCalls(runId).filter((c) => c.invocationId === invocationId);
        const lastCallErr = [...invocationCalls]
          .reverse()
          .find((c) => c.errorMessage !== null)?.errorMessage ?? null;
        const observedError = uncaughtError
          ? `host_exception: ${uncaughtError}`
          : lastAttemptErr
            ? `${lastAttemptErr.code}: ${lastAttemptErr.message}`
            : lastCallErr;
        let modelBlockedReason: string | null = null;
        if (latestRun.status === 'paused_blocked') {
          const decisionObj = latestRun.lastJevReport && typeof latestRun.lastJevReport.decision === 'object'
            ? (latestRun.lastJevReport.decision as Record<string, unknown>)
            : null;
          if (decisionObj && decisionObj.action === 'pause_blocked' && typeof decisionObj.reason === 'string') {
            modelBlockedReason = decisionObj.reason;
          }
        }
        const settled = !uncaughtError && latestRun.inFlightAttemptId === null && latestRun.status !== 'halted_unsettled';
        this.store.finishInvocation({
          invocationId,
          windowCallsUsed: this.gateway.getWindowCallsUsed(),
          windowMaxCalls: this.gateway.budget.maxTotalModelCalls,
          endPhase: latestRun.executionPhase,
          endStatus: latestRun.status,
          haltReason: latestRun.haltReason ?? (uncaughtError ? 'host_exception' : null),
          observedError,
          modelBlockedReason,
          settled,
        });
      }
    }
  }

  async startRun(input: StartRunInput): Promise<LoopRunResult> {
    this.gateway.resetLoopWindow();
    const runId = input.runId?.trim() || `run-${crypto.randomUUID().slice(0, 8)}`;
    const trimmedRequest = input.requestText?.trim() || null;
    const startInPreparation = input.prepareBeforeExecution === true
      || !input.contract
      || trimmedRequest !== null;

    if (startInPreparation) {
      if (!trimmedRequest && !input.contract) {
        throw new Error('preparation_input_required');
      }
      const worktree = await createRunWorktree({
        repoRoot: input.repoRoot,
        runId,
        ...(input.worktreesRoot ? { worktreesRoot: input.worktreesRoot } : {}),
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      });
      const targetBranch = input.targetBranch !== undefined
        ? input.targetBranch
        : resolveCurrentBranchName(input.repoRoot);

      this.store.createRun({
        runId,
        repoRoot: worktree.repoRoot,
        contractDir: input.contractDir ?? null,
        contract: null,
        draftContract: input.contract ?? null,
        requestText: trimmedRequest,
        requestSource: input.requestSource ?? null,
        executionPhase: 'preparation',
        targetBranch,
        worktreePath: worktree.worktreePath,
        runBranch: worktree.runBranch,
        startBaselineSha: worktree.startBaselineSha,
        initialPrompt: null,
        agent: input.agent ?? 'codex',
        model: input.model ?? null,
        effort: input.effort ?? null,
        roleModels: mergeRoleModels(null, input.roleModels),
      });

      const initialPendingJev: PendingJevRequest = {
        trigger: 'preparation_start',
        slice: null,
        attemptId: null,
        attemptCommitSha: worktree.startBaselineSha,
        changedPaths: worktree.getStatusChangedPaths(),
        mutatedPaths: [],
        verificationChecks: [],
        executionError: null,
        workerSignal: null,
        rawWorkerMessage: null,
        contextTokens: null,
        directive: 'Evaluate the request and any draft contract against the repository. Use `investigate` if facts are missing, `ask_user` only for outcome-changing decisions lacking repo or user authority, `pause_blocked` if externally blocked, or `begin_execution` with the finalized TaskContract when ready to implement.',
      };

      return this.runWithInvocation(runId, 'run', () => this.executeLoop({
        runId,
        worktree,
        landToTargetBranch: input.landToTargetBranch === true,
        initialPendingJev,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.stopAfterWorkerTurns !== undefined
          ? { stopAfterWorkerTurns: input.stopAfterWorkerTurns }
          : {}),
      }));
    }

    const directContract = input.contract;
    if (!directContract) {
      throw new Error('task_contract_required');
    }
    const firstSlice = directContract.slices[0];
    if (!firstSlice) {
      throw new Error('task_contract_slices_required');
    }

    const worktree = await createRunWorktree({
      repoRoot: input.repoRoot,
      runId,
      ...(input.worktreesRoot ? { worktreesRoot: input.worktreesRoot } : {}),
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
    });

    const targetBranch = input.targetBranch !== undefined
      ? input.targetBranch
      : resolveCurrentBranchName(input.repoRoot);

    const initialPrompt = renderRunContext({
      executionPhase: 'slice_execution',
      target: 'worker',
      contract: directContract,
      activeSlice: firstSlice,
      completedSliceIds: [],
      startBaselineSha: worktree.startBaselineSha,
      verifiedCheckpointSha: null,
      conditionalNotes: [],
      directive: `Implement slice "${firstSlice.sliceId}": ${firstSlice.objective}`,
    });

    this.store.createRun({
      runId,
      repoRoot: worktree.repoRoot,
      contractDir: input.contractDir ?? null,
      contract: directContract,
      executionPhase: 'slice_execution',
      targetBranch,
      worktreePath: worktree.worktreePath,
      runBranch: worktree.runBranch,
      startBaselineSha: worktree.startBaselineSha,
      initialPrompt,
      agent: input.agent ?? 'codex',
      model: input.model ?? null,
      effort: input.effort ?? null,
      roleModels: mergeRoleModels(null, input.roleModels),
    });

    return this.runWithInvocation(runId, 'run', () => this.executeLoop({
      runId,
      worktree,
      landToTargetBranch: input.landToTargetBranch === true,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.stopAfterWorkerTurns !== undefined
        ? { stopAfterWorkerTurns: input.stopAfterWorkerTurns }
        : {}),
    }));
  }

  async resumeRun(input: ResumeRunInput): Promise<LoopRunResult> {
    this.gateway.resetLoopWindow();
    const initialSnapshot = this.store.getRunSnapshot(input.runId);
    if (!initialSnapshot) {
      throw new Error(`run_not_found:${input.runId}`);
    }

    return this.runWithInvocation(initialSnapshot.run.runId, 'resume', () => this.resumeRunBody(input, initialSnapshot));
  }

  private async resumeRunBody(
    input: ResumeRunInput,
    initialSnapshot: RunSnapshot,
  ): Promise<LoopRunResult> {

    const run = initialSnapshot.run;
    if (run.status === 'completed') {
      if (input.landToTargetBranch && !run.landed && run.finalCommitSha && run.targetBranch) {
        const landRes = landCommitToTargetBranch({
          repoRoot: run.repoRoot,
          startBaselineSha: run.startBaselineSha,
          finalCommitSha: run.finalCommitSha,
          targetBranch: run.targetBranch,
        });
        this.store.updateRunState({
          runId: run.runId,
          landed: landRes.landed,
          landReason: landRes.reason ?? null,
        });
      }
      return this.buildResult(run.runId, 0, null);
    }

    const worktree = openRunWorktree({
      repoRoot: run.repoRoot,
      runId: run.runId,
      worktreePath: run.worktreePath,
      runBranch: run.runBranch,
      startBaselineSha: run.startBaselineSha,
      verifiedCheckpointSha: run.verifiedCheckpointSha,
    });

    const effectiveModel = input.model ?? run.model ?? undefined;
    const effectiveEffort = input.effort ?? run.effort ?? undefined;
    const effectiveRoleModels = mergeRoleModels(run.roleModels, input.roleModels);
    if (input.model !== undefined || input.effort !== undefined || input.roleModels !== undefined) {
      this.store.updateRunState({
        runId: run.runId,
        model: effectiveModel ?? null,
        effort: effectiveEffort ?? null,
        roleModels: effectiveRoleModels,
      });
    }

    // Unified settlement rule across live execution and resume (no OS process tracking):
    const isPreparation = run.executionPhase === 'preparation';
    const isUnsettled = run.inFlightAttemptId !== null || run.status === 'halted_unsettled';
    const dirtyPaths = worktree.getStatusChangedPaths();
    const activeSlice = isPreparation
      ? null
      : (findSlice(requireContract(run), run.activeSliceId)
        ?? requireContract(run).slices[requireContract(run).slices.length - 1]
        ?? null);

    if (isUnsettled && input.confirmSettled !== true) {
      // Unconfirmed settlement: block ALL writes/commits/resets and run read-only Jev inspection first.
      const inspectionContext = this.buildJevContext(initialSnapshot, {
        trigger: 'unsettled_resume_inspection',
        slice: activeSlice,
        attemptId: null,
        attemptCommitSha: worktree.getHeadSha(),
        changedPaths: dirtyPaths,
        mutatedPaths: [],
        verificationChecks: [],
        executionError: null,
        workerSignal: null,
        rawWorkerMessage: null,
        contextTokens: null,
        directive: 'Prior execution settlement is unconfirmed. Inspect the worktree read-only and report recommended next action without assuming the prior process has stopped.',
      }, {
        inFlightAttemptId: run.inFlightAttemptId,
        haltReason: run.haltReason,
        readOnlyInspectionOnly: true,
      });

      const inspectionModelCfg = resolveRoleModelConfig(
        { ...run, roleModels: effectiveRoleModels },
        'jev',
        effectiveModel,
        effectiveEffort,
      );
      const judgeOutcome = await this.invokeJevWithRetry({
        runId: run.runId,
        sliceId: activeSlice?.sliceId ?? null,
        worktreePath: worktree.worktreePath,
        context: inspectionContext,
        role: 'jev',
        model: inspectionModelCfg.model,
        effort: inspectionModelCfg.effort,
        sourceAttemptId: null,
        parentCallId: null,
        trigger: 'unsettled_resume_inspection',
        ...(input.signal ? { signal: input.signal } : {}),
      });

      const jevDecision = judgeOutcome.kind === 'decision' ? judgeOutcome.decision : null;
      const lastJevReport = judgeOutcome.kind === 'decision'
        ? { mode: 'read_only_unsettled_inspection', decision: judgeOutcome.decision }
        : { mode: 'read_only_unsettled_inspection', status: judgeOutcome.kind, detail: judgeOutcome.reason };
      if (judgeOutcome.kind === 'decision') {
        this.store.recordJevDecision({
          callId: judgeOutcome.callId,
          runId: run.runId,
          sourceAttemptId: null,
          decision: judgeOutcome.decision as unknown as Record<string, unknown>,
          lastJevReport,
          restoreAction: 'none',
          restoredToSha: null,
          usage: judgeOutcome.usage,
          durationMs: judgeOutcome.durationMs,
        });
      }
      this.store.updateRunState({
        runId: run.runId,
        status: 'halted_unsettled',
        haltReason: 'settlement_unconfirmed_requires_confirm_settled',
        lastJevReport,
      });

      return this.buildResult(run.runId, 0, jevDecision);
    }

    let pendingJev: PendingJevRequest | null = null;

    if (isUnsettled && input.confirmSettled === true) {
      this.store.updateRunState({
        runId: run.runId,
        inFlightAttemptId: null,
        status: 'running',
        haltReason: null,
      });
    }

    // Physical rule: once settlement is confirmed, unrecorded changes are preserved as an
    // attempt commit BEFORE any state-specific resume path runs. Preservation never owns
    // the run status; the state path below does.
    let preserved: {
      attemptId: string;
      slice: SliceDefinition;
      attemptCommitSha: string;
      changedPaths: string[];
    } | null = null;

    if (dirtyPaths.length > 0 && !isPreparation) {
      const attemptNumber = initialSnapshot.attempts.length + 1;
      const attemptId = `${run.runId}-attempt-${attemptNumber}`;
      const recoverySlice = activeSlice ?? requireContract(run).slices[0]!;
      const committed = worktree.commitSettledAttempt({
        settled: true,
        sliceId: recoverySlice.sliceId,
        attemptNumber,
        message: `relay(${run.runId}): preserved unrecorded changes on settled resume`,
      });
      this.store.recordAttempt({
        attemptId,
        runId: run.runId,
        sliceId: recoverySlice.sliceId,
        attemptNumber,
        attemptKind: 'preserved_changes',
        invocationId: this.currentInvocationId,
        threadId: run.activeThreadId,
        turnId: null,
        parentCommitSha: committed.parentCommitSha,
        attemptCommitSha: committed.attemptCommitSha,
        turnStatus: 'interrupted',
        turnSettled: true,
        changedPaths: committed.changedPaths,
        usage: null,
        executionError: null,
        signalStatus: 'missing',
        workerSignal: null,
        rawMessage: null,
      });
      preserved = {
        attemptId,
        slice: recoverySlice,
        attemptCommitSha: committed.attemptCommitSha,
        changedPaths: committed.changedPaths,
      };
    }

    // Current tree basis: the actual HEAD, joined to the attempt that recorded that commit.
    const currentTreeCommitSha = worktree.getHeadSha();
    const currentChangedPaths = isPreparation
      ? dirtyPaths
      : (preserved?.changedPaths
        ?? initialSnapshot.attempts.find(
          (attempt) => attempt.facts.attemptCommitSha === currentTreeCommitSha,
        )?.facts.changedPaths
        ?? []);

    // Facts of the attempt that caused the pause, selected only through explicit ledger
    // links: a Jev decision is recorded on the attempt Jev judged, so a decision-driven
    // pause points at that attempt; otherwise the newest recorded attempt is the pause
    // point (a recovery commit made in THIS resume is not in `initialSnapshot`).
    const pausedByJevDecision = run.status === 'paused_clarification' || run.status === 'paused_blocked';
    const lastDecisionSourceAttemptId = pausedByJevDecision
      ? this.store.getLastJevDecisionSourceAttemptId(run.runId)
      : null;
    const judgedAttempt = lastDecisionSourceAttemptId
      ? (initialSnapshot.attempts.find(
        (attempt) => attempt.attemptId === lastDecisionSourceAttemptId,
      ) ?? null)
      : null;
    const pausingAttempt = judgedAttempt
      ?? initialSnapshot.attempts[initialSnapshot.attempts.length - 1]
      ?? null;
    const pausingVerifications = pausingAttempt
      ? initialSnapshot.verifications.filter((v) => v.attemptId === pausingAttempt.attemptId)
      : [];
    const treeBasisMovedOn = pausingAttempt !== null
      && pausingAttempt.facts.attemptCommitSha !== null
      && pausingAttempt.facts.attemptCommitSha !== currentTreeCommitSha;
    const treeBasisFact = treeBasisMovedOn
      ? [
        ...(preserved ? ['Unrecorded changes were preserved in a recovery commit.'] : []),
        `The current worktree is at commit ${currentTreeCommitSha}; the execution and verification facts provided describe the earlier attempt ${pausingAttempt?.facts.attemptCommitSha}.`,
      ].join(' ')
      : null;

    const advisorResumeFields = run.pendingAdvisorQuestion
      ? {
        role: 'advisor' as const,
        advisorQuestion: run.pendingAdvisorQuestion,
        parentCallId: run.pendingAdvisorParentCallId,
      }
      : {};

    if (run.status === 'paused_clarification') {
      const answer = input.clarificationAnswer?.trim();
      if (!answer) {
        // Still waiting on the user: preserving changes does not consume the pending question.
        return this.buildResult(run.runId, 0, null);
      }
      if (run.pendingQuestionId) {
        this.store.recordClarificationAnswer({
          runId: run.runId, questionId: run.pendingQuestionId, answerText: answer,
        });
      } else {
        this.store.updateRunState({ runId: run.runId, status: 'running', haltReason: null });
      }
      // Read the exchange back from the ledger, the same source later resumes use, so the
      // answer reaching Jev never depends on which resume path delivered it. Runs stored
      // before the question ledger existed keep the answer passed on this invocation.
      const clarificationFact = clarificationFactFrom(
        this.store.getLatestAnsweredClarification(run.runId),
      ) ?? ['User clarification received:', answer];
      const isFinalGateAnswer = run.executionPhase === 'final_gate';
      pendingJev = {
        trigger: isFinalGateAnswer ? 'final_acceptance_review' : 'answer_received',
        slice: isFinalGateAnswer ? null : (preserved?.slice ?? activeSlice),
        attemptId: pausingAttempt?.attemptId ?? preserved?.attemptId ?? null,
        attemptCommitSha: currentTreeCommitSha,
        changedPaths: currentChangedPaths,
        mutatedPaths: pausingAttempt?.facts.mutatedPaths ?? [],
        verificationChecks: toCheckSummaries(pausingVerifications),
        executionError: pausingAttempt?.facts.executionError ?? null,
        workerSignal: pausingAttempt?.signals.workerSignal ?? null,
        rawWorkerMessage: pausingAttempt?.signals.rawMessage ?? null,
        contextTokens: pausingAttempt?.facts.usage?.contextTokens ?? null,
        directive: [
          ...clarificationFact,
          ...(treeBasisFact ? ['', treeBasisFact] : []),
          ...(isPreparation && dirtyPaths.length > 0
            ? ['', `Preparation worktree has unrecorded changes (no preservation commit made without active slices): ${dirtyPaths.join(', ')}`]
            : []),
          '',
          isPreparation
            ? 'Clarification received during preparation. Re-evaluate the request, investigation reports, and user answer, then choose `investigate`, `ask_user`, `pause_blocked`, or `begin_execution`.'
            : isFinalGateAnswer
              ? 'Clarification received during final acceptance review. Re-inspect the worktree against the Task SOT. Return approve_completion if satisfied, or continue_session / new_session / ask_user / pause_blocked if gaps remain.'
              : 'Choose how to proceed (continue_session / new_session / investigate / ask_user / pause_blocked).',
        ].join('\n'),
      };
    } else if (
      run.status === 'paused_blocked'
      || run.status === 'paused_judge_unavailable'
      || run.needsJevOnResume
      || (isUnsettled && input.confirmSettled === true && !preserved)
    ) {
      const isBlockedResume = run.status === 'paused_blocked';
      const isBudgetJevResume = run.status === 'halted_budget' && run.needsJevOnResume;
      const isConfirmedSettlementResume = isUnsettled && input.confirmSettled === true && !preserved;
      const previousHaltFact = run.haltReason?.trim() || null;
      const previousBlockReason = previousHaltFact ?? 'unspecified_blocker';
      this.store.updateRunState({
        runId: run.runId,
        status: 'running',
        haltReason: null,
      });
      const hasFinalAcceptanceForAttempt = pausingAttempt !== null
        && this.store.listDecisionCalls(run.runId).some(
          (c) => c.trigger === 'final_acceptance_review' && c.sourceAttemptId === pausingAttempt.attemptId,
        );
      const isFinalAcceptanceResume = run.executionPhase === 'final_gate'
        && (!isConfirmedSettlementResume || hasFinalAcceptanceForAttempt);
      // A halt after the answer arrived (judge unavailable, budget, unsettled investigation)
      // must not drop the exchange: it stays the latest fact Jev judged on, so read it from the ledger here too.
      const answeredClarification = clarificationFactFrom(
        this.store.getLatestAnsweredClarification(run.runId),
      );
      pendingJev = {
        trigger: isFinalAcceptanceResume
          ? 'final_acceptance_review'
          : isConfirmedSettlementResume
            ? 'resumed_after_confirmed_settlement'
            : isBlockedResume
              ? 'resumed_from_blocked'
              : isBudgetJevResume
                ? 'resumed_after_budget_halt'
                : 'resumed_judge_retry',
        slice: isFinalAcceptanceResume ? null : (preserved?.slice ?? activeSlice),
        attemptId: pausingAttempt?.attemptId ?? preserved?.attemptId ?? null,
        attemptCommitSha: currentTreeCommitSha,
        changedPaths: currentChangedPaths,
        mutatedPaths: pausingAttempt?.facts.mutatedPaths ?? [],
        verificationChecks: toCheckSummaries(pausingVerifications),
        executionError: pausingAttempt?.facts.executionError ?? null,
        workerSignal: pausingAttempt?.signals.workerSignal ?? null,
        rawWorkerMessage: pausingAttempt?.signals.rawMessage ?? null,
        contextTokens: pausingAttempt?.facts.usage?.contextTokens ?? null,
        ...advisorResumeFields,
        directive: [
          // This branch joins with spaces; keep the exchange on its own lines so the
          // answer's end stays unambiguous next to the following facts.
          ...(answeredClarification ? [`${answeredClarification.join('\n')}\n`] : []),
          ...(treeBasisFact ? [treeBasisFact] : []),
          ...(isFinalAcceptanceResume
            ? [
              ...(previousHaltFact ? [`Previous halt fact: "${previousHaltFact}".`] : []),
              'Resuming final acceptance review. Inspect the worktree read-only against the Task SOT (acceptance criteria, constraints, non-goals) and any Project Reference Docs. Return approve_completion if satisfied, or continue_session / new_session / ask_user / pause_blocked if gaps remain.',
            ]
            : isConfirmedSettlementResume
              ? [
                dirtyPaths.length > 0
                  ? `Operator confirmed prior execution settled with unrecorded worktree changes (${dirtyPaths.join(', ')}). Inspect the worktree and choose how to proceed.`
                  : 'Operator confirmed prior execution settled with a clean worktree. Choose how to proceed.',
              ]
              : isBlockedResume
                ? [`Run was previously paused with block reason: "${previousBlockReason}". Operator requested resume. Inspect the preserved worktree and current state, and choose the next action.`]
                : isBudgetJevResume
                  ? ['Run previously halted on continuous-loop budget before Jev judgment. Operator requested resume. Inspect the preserved state and choose the next action.']
                  : ['A Jev judgment was pending when execution stopped, or a previous judgment failed. Operator requested resume. Inspect the preserved state and choose the next action.']),
        ].join(' '),
      };
    } else if (preserved) {
      this.store.updateRunState({
        runId: run.runId,
        status: 'running',
        haltReason: null,
        needsJevOnResume: false,
      });
      pendingJev = {
        trigger: 'resumed_with_preserved_unrecorded_changes',
        slice: preserved.slice,
        attemptId: pausingAttempt?.attemptId ?? preserved.attemptId,
        attemptCommitSha: preserved.attemptCommitSha,
        changedPaths: preserved.changedPaths,
        mutatedPaths: pausingAttempt?.facts.mutatedPaths ?? [],
        verificationChecks: toCheckSummaries(pausingVerifications),
        executionError: pausingAttempt?.facts.executionError ?? null,
        workerSignal: pausingAttempt?.signals.workerSignal ?? null,
        rawWorkerMessage: pausingAttempt?.signals.rawMessage ?? null,
        contextTokens: pausingAttempt?.facts.usage?.contextTokens ?? null,
        ...advisorResumeFields,
        directive: `Unrecorded changes were preserved in a recovery commit (${preserved.attemptCommitSha}). ${treeBasisFact ?? ''} Inspect the tree and choose how to proceed.`.replace(/\s+/g, ' ').trim(),
      };
    } else {
      this.store.updateRunState({
        runId: run.runId,
        status: 'running',
        haltReason: null,
      });
      if (isPreparation) {
        pendingJev = {
          trigger: 'preparation_resume',
          slice: null,
          attemptId: null,
          attemptCommitSha: currentTreeCommitSha,
          changedPaths: dirtyPaths,
          mutatedPaths: [],
          verificationChecks: [],
          executionError: null,
          workerSignal: null,
          rawWorkerMessage: null,
          contextTokens: null,
          directive: dirtyPaths.length > 0
            ? `Resuming preparation with unrecorded worktree changes (${dirtyPaths.join(', ')}). Inspect the worktree and choose how to proceed.`
            : 'Resuming preparation. Review the request, investigation reports, and clarifications, then choose the next action.',
        };
      }
    }

    return this.executeLoop({
      runId: run.runId,
      worktree,
      landToTargetBranch: input.landToTargetBranch === true,
      initialPendingJev: pendingJev,
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.stopAfterWorkerTurns !== undefined
        ? { stopAfterWorkerTurns: input.stopAfterWorkerTurns }
        : {}),
    });
  }

  private async executeLoop(input: {
    runId: string;
    worktree: RunWorktreeHandle;
    landToTargetBranch: boolean;
    initialPendingJev?: PendingJevRequest | null;
    model?: string;
    effort?: string;
    signal?: AbortSignal;
    stopAfterWorkerTurns?: number;
  }): Promise<LoopRunResult> {
    let workerTurnsExecuted = 0;
    let lastJevDecision: JevDecision | null = null;
    let pendingJev: PendingJevRequest | null = input.initialPendingJev ?? null;

    while (true) {
      if (pendingJev) {
        const req = pendingJev;
        pendingJev = null;
        const applied = await this.consultJevAndApply({
          runId: input.runId,
          worktree: input.worktree,
          request: req,
          landToTargetBranch: input.landToTargetBranch,
          model: input.model ?? null,
          effort: input.effort ?? null,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        lastJevDecision = applied.decision ?? lastJevDecision;
        if (applied.nextPendingJev) {
          pendingJev = applied.nextPendingJev;
        }
        if (!applied.continueLoop) {
          return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
        }
        continue;
      }

      const snapshot = this.store.getRunSnapshot(input.runId);
      if (!snapshot) throw new Error(`run_not_found:${input.runId}`);
      const run = snapshot.run;

      if (run.executionPhase === 'preparation') {
        pendingJev = {
          trigger: 'preparation_continue',
          slice: null,
          attemptId: null,
          attemptCommitSha: input.worktree.getHeadSha(),
          changedPaths: input.worktree.getStatusChangedPaths(),
          mutatedPaths: [],
          verificationChecks: [],
          executionError: null,
          workerSignal: null,
          rawWorkerMessage: null,
          contextTokens: null,
          directive: 'Continue preparation based on the latest observed facts and choose the next action.',
        };
        continue;
      }

      if (run.executionPhase === 'final_gate') {
        const lastAttempt = snapshot.attempts[snapshot.attempts.length - 1];
        const finalSlice = requireContract(run).slices[requireContract(run).slices.length - 1]!;
        const fgOutcome = await this.runFinalGate({
          runId: input.runId,
          snapshot,
          worktree: input.worktree,
          contract: requireContract(run),
          lastAttemptId: lastAttempt?.attemptId ?? `${input.runId}-final-gate`,
          lastAttemptCommitSha: lastAttempt?.facts.attemptCommitSha ?? input.worktree.getHeadSha(),
          finalSlice,
        });
        if (fgOutcome.kind === 'halted') {
          return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
        }
        pendingJev = fgOutcome.pendingJev;
        continue;
      }

      if (
        input.stopAfterWorkerTurns !== undefined
        && workerTurnsExecuted >= input.stopAfterWorkerTurns
      ) {
        return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
      }

      const activeSlice = findSlice(requireContract(run), run.activeSliceId);
      if (!activeSlice) {
        this.store.updateRunState({ runId: input.runId, executionPhase: 'final_gate' });
        continue;
      }

      const attemptNumber = snapshot.attempts.length + 1;
      const attemptId = `${input.runId}-attempt-${attemptNumber}`;
      const contract = requireContract(run);
      const basePrompt = run.pendingPrompt ?? renderRunContext({
        target: 'worker',
        contract,
        activeSlice,
        completedSliceIds: completedSliceIdsOf(snapshot),
        startBaselineSha: run.startBaselineSha,
        verifiedCheckpointSha: run.verifiedCheckpointSha,
        conditionalNotes: run.conditionalNotes,
        directive: `Implement slice "${activeSlice.sliceId}": ${activeSlice.objective}`,
      });

      const workerModelCfg = resolveRoleModelConfig(run, 'worker', input.model ?? null, input.effort ?? null);
      const contractChars = computeContractChars(contract);

      const workerCall = await this.gateway.invoke(
        { runId: input.runId, sliceId: activeSlice.sliceId },
        async (budget) => {
          const runtimeMeta = renderRuntimeCallMetaSection({
            callBudget: budget,
            activeModelMeta: {
              role: 'worker',
              model: workerModelCfg.model,
              effort: workerModelCfg.effort,
            },
          });
          const deliveredPrompt = runtimeMeta ? `${basePrompt}\n\n${runtimeMeta}` : basePrompt;
          const startedAt = Date.now();
          this.store.prepareWorkerAttempt({
            attemptId,
            runId: input.runId,
            sliceId: activeSlice.sliceId,
            attemptNumber,
            invocationId: this.currentInvocationId,
            threadId: run.activeThreadId,
            promptChars: deliveredPrompt.length,
            contractChars,
          });
          const outcome = await this.adapter.runTurn({
            runId: input.runId,
            cwd: input.worktree.worktreePath,
            prompt: deliveredPrompt,
            resumeThreadId: run.activeThreadId,
            ...(workerModelCfg.model ? { model: workerModelCfg.model } : {}),
            ...(workerModelCfg.effort ? { effort: workerModelCfg.effort } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          });
          return {
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            promptChars: deliveredPrompt.length,
          };
        },
      );

      if (!workerCall.allowed) {
        this.store.updateRunState({
          runId: input.runId,
          inFlightAttemptId: null,
          status: 'halted_budget',
          haltReason: workerCall.reason,
        });
        return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
      }

      workerTurnsExecuted += 1;
      const { outcome, durationMs, promptChars } = workerCall.value;

      if (!outcome.turnSettled) {
        this.store.finishWorkerAttempt({
          attemptId,
          runId: input.runId,
          threadId: outcome.threadId,
          turnId: outcome.turnId,
          parentCommitSha: input.worktree.getHeadSha(),
          attemptCommitSha: null,
          turnStatus: outcome.status,
          turnSettled: false,
          changedPaths: [],
          usage: outcome.usage,
          executionError: outcome.executionError,
          signalStatus: outcome.signalStatus,
          workerSignal: outcome.signal,
          rawMessage: outcome.rawMessage,
          promptChars,
          contractChars,
          durationMs,
          clearInFlight: false,
        });
        this.store.updateRunState({
          runId: input.runId,
          status: 'halted_unsettled',
          haltReason: outcome.executionError?.code ?? 'worker_turn_unsettled',
        });
        return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
      }

      const committed = input.worktree.commitSettledAttempt({
        settled: true,
        sliceId: activeSlice.sliceId,
        attemptNumber,
      });

      this.store.finishWorkerAttempt({
        attemptId,
        runId: input.runId,
        threadId: outcome.threadId,
        turnId: outcome.turnId,
        parentCommitSha: committed.parentCommitSha,
        attemptCommitSha: committed.attemptCommitSha,
        turnStatus: outcome.status,
        turnSettled: true,
        changedPaths: committed.changedPaths,
        usage: outcome.usage,
        executionError: outcome.executionError,
        signalStatus: outcome.signalStatus,
        workerSignal: outcome.signal,
        rawMessage: outcome.rawMessage,
        promptChars,
        contractChars,
        durationMs,
        clearInFlight: true,
      });

      this.store.updateRunState({
        runId: input.runId,
        activeThreadId: outcome.threadId,
      });

      const cleanSignal = outcome.status === 'completed'
        && outcome.executionError === null
        && outcome.signalStatus === 'valid'
        && outcome.signal !== null
        ? outcome.signal
        : null;

      if (!cleanSignal) {
        pendingJev = {
          trigger: outcome.executionError ? 'worker_execution_error' : 'worker_signal_anomaly',
          slice: activeSlice,
          attemptId,
          attemptCommitSha: committed.attemptCommitSha,
          changedPaths: committed.changedPaths,
          mutatedPaths: [],
          verificationChecks: [],
          executionError: outcome.executionError,
          workerSignal: outcome.signal,
          rawWorkerMessage: outcome.rawMessage,
          contextTokens: outcome.usage?.contextTokens ?? null,
          directive: 'Worker turn ended with an error or non-conforming signal. Attempt changes are preserved; inspect and decide the next action.',
        };
        continue;
      }

      if (cleanSignal.status === 'continue') {
        const nextPrompt = renderRunContext({
          target: 'worker',
          contract: requireContract(run),
          activeSlice,
          completedSliceIds: completedSliceIdsOf(snapshot),
          startBaselineSha: run.startBaselineSha,
          verifiedCheckpointSha: run.verifiedCheckpointSha,
          lastAttemptCommitSha: committed.attemptCommitSha,
          contextTokens: outcome.usage?.contextTokens ?? null,
          workerSignal: cleanSignal,
          changedPaths: committed.changedPaths,
          conditionalNotes: run.conditionalNotes,
          directive: `Continue implementing slice "${activeSlice.sliceId}" from your last progress: ${cleanSignal.summary}`,
        });
        this.store.updateRunState({
          runId: input.runId,
          pendingPrompt: nextPrompt,
        });
        continue;
      }

      if (cleanSignal.status === 'question') {
        pendingJev = {
          trigger: 'worker_question',
          slice: activeSlice,
          attemptId,
          attemptCommitSha: committed.attemptCommitSha,
          changedPaths: committed.changedPaths,
          mutatedPaths: [],
          verificationChecks: [],
          executionError: null,
          workerSignal: cleanSignal,
          rawWorkerMessage: outcome.rawMessage,
          contextTokens: outcome.usage?.contextTokens ?? null,
          directive: `Worker asked: "${cleanSignal.summary}". Answer from the repository/contract via continue_session/new_session if possible, or return ask_user if genuine user judgment is required.`,
        };
        continue;
      }

      // cleanSignal.status === 'ready' -> Host slice verification
      const verifyResult = await this.runVerificationChecks({
        runId: input.runId,
        sliceId: activeSlice.sliceId,
        attemptId,
        phase: 'slice',
        specs: activeSlice.skipVerification ? [] : activeSlice.verificationCommands,
        worktree: input.worktree,
      });

      if (verifyResult.kind === 'unsettled') {
        return this.buildResult(input.runId, workerTurnsExecuted, lastJevDecision);
      }

      if (verifyResult.kind === 'mutated') {
        this.store.updateAttemptMutatedPaths(attemptId, verifyResult.mutatedPaths);
        pendingJev = {
          trigger: 'verification_mutated_worktree',
          slice: activeSlice,
          attemptId,
          attemptCommitSha: committed.attemptCommitSha,
          changedPaths: committed.changedPaths,
          mutatedPaths: verifyResult.mutatedPaths,
          verificationChecks: verifyResult.checks,
          executionError: null,
          workerSignal: cleanSignal,
          rawWorkerMessage: null,
          contextTokens: outcome.usage?.contextTokens ?? null,
          directive: 'Verification mutated files in the worktree. Verification does not auto-commit changes; inspect the mutated paths and direct the worker to finalize the workspace before re-verifying.',
        };
        continue;
      }

      if (verifyResult.kind === 'failed') {
        pendingJev = {
          trigger: 'slice_verification_failed',
          slice: activeSlice,
          attemptId,
          attemptCommitSha: committed.attemptCommitSha,
          changedPaths: committed.changedPaths,
          mutatedPaths: [],
          verificationChecks: verifyResult.checks,
          executionError: null,
          workerSignal: cleanSignal,
          rawWorkerMessage: null,
          contextTokens: outcome.usage?.contextTokens ?? null,
          directive: 'Slice verification failed. Inspect the preserved attempt tree and verification output, then choose continue_session, new_session (keep/restore_checkpoint), ask_user, or pause_blocked.',
        };
        continue;
      }

      // Slice verification passed cleanly with zero worktree mutations!
      input.worktree.markVerifiedCheckpoint(committed.attemptCommitSha);
      const nextSlice = nextSliceAfter(requireContract(run), activeSlice.sliceId);
      this.store.markSliceCompleted({
        runId: input.runId,
        sliceId: activeSlice.sliceId,
        verifiedCommitSha: committed.attemptCommitSha,
        nextSliceId: nextSlice?.sliceId ?? null,
      });

      if (!nextSlice) {
        continue;
      }

      const transitionMode = this.sessionTransitionPolicy.selectSliceTransitionMode({
        completedSliceId: activeSlice.sliceId,
        nextSliceId: nextSlice.sliceId,
        independentBoundary: nextSlice.independentBoundary,
        contextTokens: outcome.usage?.contextTokens ?? null,
      });

      if (transitionMode === 'ask_jev') {
        pendingJev = {
          trigger: 'slice_transition',
          slice: nextSlice,
          attemptId,
          attemptCommitSha: committed.attemptCommitSha,
          changedPaths: committed.changedPaths,
          mutatedPaths: [],
          verificationChecks: verifyResult.checks,
          executionError: null,
          workerSignal: cleanSignal,
          rawWorkerMessage: null,
          contextTokens: outcome.usage?.contextTokens ?? null,
          independentBoundary: nextSlice.independentBoundary,
          directive: `Slice "${activeSlice.sliceId}" passed verification. Next slice is "${nextSlice.sliceId}" (independentBoundary=${nextSlice.independentBoundary}). Choose continue_session or new_session (workspace: "keep") based on observed contextTokens and slice boundary.`,
        };
      } else {
        const updatedSnapshot = this.store.getRunSnapshot(input.runId)!;
        const nextPrompt = renderRunContext({
          target: 'worker',
          contract: requireContract(run),
          activeSlice: nextSlice,
          completedSliceIds: completedSliceIdsOf(updatedSnapshot),
          startBaselineSha: run.startBaselineSha,
          verifiedCheckpointSha: committed.attemptCommitSha,
          lastAttemptCommitSha: committed.attemptCommitSha,
          contextTokens: outcome.usage?.contextTokens ?? null,
          independentBoundary: nextSlice.independentBoundary,
          conditionalNotes: updatedSnapshot.run.conditionalNotes,
          directive: `Proceed to slice "${nextSlice.sliceId}": ${nextSlice.objective}`,
        });
        this.store.updateRunState({
          runId: input.runId,
          pendingPrompt: nextPrompt,
        });
      }
    }
  }

  private async runVerificationChecks(input: {
    runId: string;
    sliceId: string;
    attemptId: string;
    phase: 'slice' | 'final_gate';
    specs: readonly { command: string; timeoutMs: number }[];
    worktree: RunWorktreeHandle;
  }): Promise<
    | { kind: 'passed'; checks: VerificationCheckSummary[] }
    | { kind: 'failed'; checks: VerificationCheckSummary[] }
    | { kind: 'mutated'; checks: VerificationCheckSummary[]; mutatedPaths: string[] }
    | { kind: 'unsettled' }
  > {
    if (input.specs.length === 0) {
      return { kind: 'passed', checks: [] };
    }

    const treeBefore = input.worktree.getTreeSha('HEAD');
    const guardId = `${input.attemptId}:${input.phase}:verify`;
    this.store.setInFlightAttempt(input.runId, guardId);

    const plannedVerificationIds = input.specs.map(
      (_, idx) => `${input.attemptId}-${input.phase}-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
    );
    const logDir = path.join(this.logsRoot, input.runId);

    const collected = await this.factCollector.runChecks({
      cwd: input.worktree.worktreePath,
      phase: input.phase,
      specs: input.specs,
      logDir,
      verificationIds: plannedVerificationIds,
    });

    this.store.recordVerifications(
      collected.checks.map((check, idx) => ({
        verificationId: check.verificationId ?? plannedVerificationIds[idx] ?? `${input.attemptId}-${input.phase}-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
        runId: input.runId,
        sliceId: input.sliceId,
        attemptId: input.attemptId,
        invocationId: this.currentInvocationId,
        commandIndex: check.commandIndex ?? idx,
        phase: input.phase,
        command: check.command,
        exitCode: check.exitCode,
        timedOut: check.timedOut,
        processSettled: check.processSettled,
        durationMs: check.durationMs,
        stdoutExcerpt: check.stdoutExcerpt,
        stderrExcerpt: check.stderrExcerpt,
        stdoutLogPath: check.stdoutLogPath ?? null,
        stderrLogPath: check.stderrLogPath ?? null,
        stdoutFileTruncated: check.stdoutFileTruncated === true,
        stderrFileTruncated: check.stderrFileTruncated === true,
        logPersistError: check.logPersistError ?? null,
        passed: check.passed,
      })),
    );

    if (!collected.allSettled) {
      this.store.updateRunState({
        runId: input.runId,
        status: 'halted_unsettled',
        haltReason: `${input.phase}_verification_process_unsettled`,
      });
      return { kind: 'unsettled' };
    }

    this.store.setInFlightAttempt(input.runId, null);

    const summaries = toCheckSummaries(collected.checks);
    const mutatedPaths = input.worktree.getStatusChangedPaths();
    const treeAfter = input.worktree.getTreeSha('HEAD');

    if (mutatedPaths.length > 0 || treeAfter !== treeBefore) {
      return {
        kind: 'mutated',
        checks: summaries,
        mutatedPaths: mutatedPaths.length > 0 ? mutatedPaths : ['HEAD'],
      };
    }

    if (!collected.allPassed) {
      return { kind: 'failed', checks: summaries };
    }

    return { kind: 'passed', checks: summaries };
  }

  private async runFinalGate(input: {
    runId: string;
    snapshot: RunSnapshot;
    worktree: RunWorktreeHandle;
    contract: TaskContract;
    lastAttemptId: string;
    lastAttemptCommitSha: string;
    finalSlice: SliceDefinition;
  }): Promise<
    | { kind: 'halted' }
    | { kind: 'jev'; pendingJev: PendingJevRequest }
  > {
    const specs = input.contract.finalGateSkipVerification ? [] : input.contract.finalGateCommands;
    let passedChecks: VerificationCheckSummary[] = [];

    const canReuseSliceChecks = (
      input.contract.slices.length === 1
      && !input.contract.finalGateSkipVerification
      && !input.finalSlice.skipVerification
      && specs.length > 0
      && specsEqual(specs, input.finalSlice.verificationCommands)
      && input.worktree.getStatusChangedPaths().length === 0
      && input.worktree.getHeadSha() === input.lastAttemptCommitSha
    );

    const priorSliceChecks = canReuseSliceChecks
      ? input.snapshot.verifications.filter(
        (v) => v.attemptId === input.lastAttemptId && v.phase === 'slice',
      )
      : [];

    if (
      canReuseSliceChecks
      && priorSliceChecks.length === specs.length
      && priorSliceChecks.every((c) => c.passed)
    ) {
      passedChecks = toCheckSummaries(priorSliceChecks);
    } else {
      const fgVerify = await this.runVerificationChecks({
        runId: input.runId,
        sliceId: input.finalSlice.sliceId,
        attemptId: input.lastAttemptId,
        phase: 'final_gate',
        specs,
        worktree: input.worktree,
      });

      if (fgVerify.kind === 'unsettled') {
        return { kind: 'halted' };
      }

      if (fgVerify.kind === 'mutated' || fgVerify.kind === 'failed') {
        this.store.reactivateSliceForFinalGateRecovery(input.runId, input.finalSlice.sliceId);
        if (fgVerify.kind === 'mutated') {
          this.store.updateAttemptMutatedPaths(input.lastAttemptId, fgVerify.mutatedPaths);
        }
        return {
          kind: 'jev',
          pendingJev: {
            trigger: fgVerify.kind === 'mutated' ? 'verification_mutated_worktree' : 'final_gate_verification_failed',
            slice: input.finalSlice,
            attemptId: input.lastAttemptId,
            attemptCommitSha: input.lastAttemptCommitSha,
            changedPaths: [],
            mutatedPaths: fgVerify.kind === 'mutated' ? fgVerify.mutatedPaths : [],
            verificationChecks: fgVerify.checks,
            executionError: null,
            workerSignal: null,
            rawWorkerMessage: null,
            contextTokens: null,
            directive: fgVerify.kind === 'mutated'
              ? 'Final gate verification mutated worktree files. Inspect and direct the worker to finalize the workspace.'
              : 'Final gate verification failed. Inspect the worktree and verification output, then direct recovery.',
          },
        };
      }

      passedChecks = fgVerify.checks;
    }

    const lastAttempt = input.snapshot.attempts[input.snapshot.attempts.length - 1] ?? null;
    return {
      kind: 'jev',
      pendingJev: {
        trigger: 'final_acceptance_review',
        slice: null,
        attemptId: input.lastAttemptId,
        attemptCommitSha: input.lastAttemptCommitSha,
        changedPaths: lastAttempt?.facts.changedPaths ?? [],
        mutatedPaths: [],
        verificationChecks: passedChecks,
        executionError: null,
        workerSignal: lastAttempt?.signals.workerSignal ?? null,
        rawWorkerMessage: null,
        contextTokens: lastAttempt?.facts.usage?.contextTokens ?? null,
        directive: 'All slices and Host verification checks passed. Inspect the worktree read-only against the Task SOT (acceptance criteria, constraints, non-goals) and any Project Reference Docs. Return approve_completion if satisfied, or continue_session / new_session / ask_user / pause_blocked if gaps remain.',
      },
    };
  }

  private async invokeJevWithRetry(input: {
    runId: string;
    sliceId: string | null;
    worktreePath: string;
    context: RunContext;
    role?: DecisionCallRole;
    model: string | null;
    effort: string | null;
    sourceAttemptId: string | null;
    parentCallId: string | null;
    trigger: string;
    signal?: AbortSignal;
  }): Promise<
    | { kind: 'decision'; decision: JevDecision; callId: string; usage: WorkerUsage | null; durationMs: number }
    | { kind: 'budget_exceeded'; reason: string }
    | { kind: 'unavailable'; reason: string }
  > {
    let failedAttempts = 0;
    let lastError = 'jev_judge_unavailable';
    const contractChars = computeContractChars(
      input.context.executionPhase === 'preparation'
        ? (input.context.draftContract ?? null)
        : input.context.contract,
    );

    while (true) {
      const gatewayRes = await this.gateway.invoke(
        { runId: input.runId, sliceId: input.sliceId },
        async (budget) => {
          const callId = `call-${crypto.randomUUID().slice(0, 8)}`;
          let capturedUsage: WorkerUsage | null = null;
          const startedAt = Date.now();
          const role = input.role ?? 'jev';
          const contextWithBudget: RunContext = {
            ...input.context,
            callBudget: budget,
            activeModelMeta: {
              role,
              model: input.model,
              effort: input.effort,
            },
          };
          this.store.prepareJevCall({
            callId,
            runId: input.runId,
            role,
            invocationId: this.currentInvocationId,
            sourceAttemptId: input.sourceAttemptId,
            parentCallId: input.parentCallId,
            trigger: input.trigger,
            model: input.model,
            effort: input.effort,
            contractChars,
          });
          try {
            const decision = await this.jevJudge.judge({
              runId: input.runId,
              worktreePath: input.worktreePath,
              context: contextWithBudget,
              model: input.model,
              effort: input.effort,
              onUsage: (u) => { capturedUsage = u; },
              onPromptRendered: (renderedPrompt) => {
                this.store.updateDecisionCallPromptMeta(callId, renderedPrompt.length, contractChars);
              },
              ...(input.signal ? { signal: input.signal } : {}),
            });
            return {
              ok: true as const,
              decision,
              callId,
              usage: capturedUsage,
              durationMs: Math.max(0, Date.now() - startedAt),
            };
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.store.finishJevCallError(
              callId,
              errorMessage,
              capturedUsage,
              Math.max(0, Date.now() - startedAt),
            );
            return { ok: false as const, errorMessage };
          }
        },
      );

      if (!gatewayRes.allowed) {
        return { kind: 'budget_exceeded', reason: gatewayRes.reason };
      }

      if (gatewayRes.value.ok) {
        return {
          kind: 'decision',
          decision: gatewayRes.value.decision,
          callId: gatewayRes.value.callId,
          usage: gatewayRes.value.usage,
          durationMs: gatewayRes.value.durationMs,
        };
      }

      failedAttempts += 1;
      lastError = gatewayRes.value.errorMessage;
      if (!this.retryPolicy.shouldRetryJudgeCall({ failedAttempts, errorMessage: lastError })) {
        return { kind: 'unavailable', reason: lastError };
      }
    }
  }

  private buildJevContext(
    snapshot: RunSnapshot,
    request: PendingJevRequest,
    unsettledInfo?: {
      inFlightAttemptId: string | null;
      haltReason: string | null;
      readOnlyInspectionOnly: boolean;
    } | null,
  ): RunContext {
    const run = snapshot.run;
    const investigations = this.store.listInvestigationCalls(run.runId).map((inv) => ({
      callId: inv.callId,
      trigger: inv.trigger,
      reportText: inv.reportText,
      errorMessage: inv.errorMessage,
    }));
    const clarifications = this.store.listClarificationQuestions(run.runId).map((q) => ({
      questionId: q.questionId,
      questionText: q.questionText,
      answerText: q.answerText,
    }));

    const isAdvisorCall = request.role === 'advisor';
    const allowAdvisorEscalation = !isAdvisorCall
      && !unsettledInfo?.readOnlyInspectionOnly
      && hasAdvisorConfigured(run.roleModels);

    const common = {
      runId: run.runId,
      startBaselineSha: run.startBaselineSha,
      verifiedCheckpointSha: run.verifiedCheckpointSha,
      lastAttemptCommitSha: request.attemptCommitSha,
      contextTokens: request.contextTokens,
      ...(request.independentBoundary !== undefined
        ? { independentBoundary: request.independentBoundary }
        : {}),
      trigger: request.trigger,
      executionError: request.executionError,
      workerSignal: request.workerSignal,
      rawWorkerMessage: request.rawWorkerMessage,
      changedPaths: request.changedPaths,
      mutatedPaths: request.mutatedPaths,
      verificationChecks: request.verificationChecks,
      investigations,
      clarifications,
      allowAdvisorEscalation,
      ...(request.advisorQuestion ? { advisorEscalationQuestion: request.advisorQuestion } : {}),
      ...(unsettledInfo ? { unsettledInfo } : {}),
      conditionalNotes: run.conditionalNotes,
      directive: request.directive,
    };

    if (run.executionPhase === 'preparation') {
      return {
        ...common,
        executionPhase: 'preparation',
        target: 'jev',
        runId: run.runId,
        requestText: run.requestText,
        requestSource: run.requestSource,
        draftContract: run.draftContract,
      };
    }

    return {
      ...common,
      executionPhase: run.executionPhase,
      target: 'jev',
      contract: requireContract(run),
      activeSlice: request.slice,
      completedSliceIds: completedSliceIdsOf(snapshot),
    };
  }

  private async consultJevAndApply(input: {
    runId: string;
    worktree: RunWorktreeHandle;
    request: PendingJevRequest;
    landToTargetBranch: boolean;
    model: string | null;
    effort: string | null;
    signal?: AbortSignal;
  }): Promise<{ continueLoop: boolean; decision: JevDecision | null; nextPendingJev?: PendingJevRequest | null }> {
    const snapshot = this.store.getRunSnapshot(input.runId);
    if (!snapshot) throw new Error(`run_not_found:${input.runId}`);
    const run = snapshot.run;

    const jevContext = this.buildJevContext(snapshot, input.request);
    const callRole: 'jev' | 'advisor' = input.request.role === 'advisor' ? 'advisor' : 'jev';
    const judgeModelCfg = resolveRoleModelConfig(run, callRole, input.model, input.effort);

    const outcome = await this.invokeJevWithRetry({
      runId: input.runId,
      sliceId: input.request.slice?.sliceId ?? null,
      worktreePath: input.worktree.worktreePath,
      context: jevContext,
      role: callRole,
      model: judgeModelCfg.model,
      effort: judgeModelCfg.effort,
      sourceAttemptId: input.request.attemptId,
      parentCallId: input.request.parentCallId ?? null,
      trigger: input.request.trigger,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (outcome.kind === 'budget_exceeded') {
      this.store.updateRunState({
        runId: input.runId,
        status: 'halted_budget',
        haltReason: outcome.reason,
        needsJevOnResume: true,
      });
      return { continueLoop: false, decision: null };
    }

    if (outcome.kind === 'unavailable') {
      // Never fabricate a static restore_checkpoint fallback; preserve worktree and pause cleanly.
      this.store.updateRunState({
        runId: input.runId,
        status: 'paused_judge_unavailable',
        haltReason: outcome.reason,
        needsJevOnResume: true,
      });
      return { continueLoop: false, decision: null };
    }

    const decision = outcome.decision;
    const allowedActions = getAllowedJevActions({
      executionPhase: run.executionPhase,
      trigger: input.request.trigger,
      allowAdvisorEscalation: callRole !== 'advisor' && hasAdvisorConfigured(run.roleModels),
    });
    if (!allowedActions.includes(decision.action)) {
      if (decision.action === 'approve_completion') {
        throw new Error('jev_decision_approve_completion_not_allowed');
      }
      throw new Error(`jev_decision_action_not_allowed:${decision.action}`);
    }

    const lastJevReport = { trigger: input.request.trigger, role: callRole, decision };
    const baseCall = {
      callId: outcome.callId,
      runId: input.runId,
      sourceAttemptId: input.request.attemptId,
      decision: decision as unknown as Record<string, unknown>,
      lastJevReport,
      usage: outcome.usage,
      durationMs: outcome.durationMs,
      clearPendingAdvisor: callRole === 'advisor',
    };

    if (decision.action === 'consult_advisor') {
      this.store.recordConsultAdvisorDecision({
        ...baseCall,
        restoreAction: 'none',
        restoredToSha: null,
        question: decision.question,
      });
      const nextPendingJev: PendingJevRequest = {
        ...input.request,
        role: 'advisor',
        advisorQuestion: decision.question,
        parentCallId: outcome.callId,
        directive: `Base Jev escalated this judgment to Advisor. Resolve the Advisor Escalation Question above using the observed facts and return the final action decision directly.`,
      };
      return { continueLoop: true, decision, nextPendingJev };
    }

    if (decision.action === 'investigate') {
      // Keep pendingAdvisor* intact if advisor is the caller so any halt during investigation
      // still resumes at the advisor rather than falling back to base Jev.
      this.store.recordJevDecision({
        ...baseCall,
        clearPendingAdvisor: false,
        restoreAction: 'none',
        restoredToSha: null,
      });

      if (!this.investigationRunner) {
        this.store.updateRunState({
          runId: input.runId,
          status: 'paused_blocked',
          haltReason: 'investigation_runner_unavailable',
        });
        return { continueLoop: false, decision };
      }

      const invModelCfg = resolveRoleModelConfig(run, 'jev', input.model, input.effort);
      const invContractChars = computeContractChars(
        jevContext.executionPhase === 'preparation'
          ? (jevContext.draftContract ?? null)
          : jevContext.contract,
      );

      const invGatewayRes = await this.gateway.invoke(
        { runId: input.runId, sliceId: null },
        async (budget) => {
          const invCallId = `${input.runId}-inv-${crypto.randomUUID().slice(0, 8)}`;
          const startedAt = Date.now();
          const invContext: RunContext = {
            ...jevContext,
            callBudget: budget,
            activeModelMeta: {
              role: 'investigation',
              model: invModelCfg.model,
              effort: invModelCfg.effort,
            },
          };
          const invPrompt = [
            renderRunContext(invContext),
            '',
            '## Investigation Directive',
            decision.directive,
            '',
            'Return JSON `{ "report": "..." }` with your observed facts and concrete file paths.',
          ].join('\n');
          this.store.prepareInvestigationCall({
            callId: invCallId,
            runId: input.runId,
            invocationId: this.currentInvocationId,
            sourceAttemptId: input.request.attemptId,
            parentCallId: outcome.callId,
            trigger: 'jev_investigate',
            model: invModelCfg.model,
            effort: invModelCfg.effort,
            promptChars: invPrompt.length,
            contractChars: invContractChars,
          });
          try {
            const invOutcome = await this.investigationRunner!.investigate({
              runId: input.runId,
              worktreePath: input.worktree.worktreePath,
              prompt: invPrompt,
              model: invModelCfg.model,
              effort: invModelCfg.effort,
              onPromptRendered: (renderedPrompt) => {
                this.store.updateDecisionCallPromptMeta(invCallId, renderedPrompt.length, invContractChars);
              },
              ...(input.signal ? { signal: input.signal } : {}),
            });
            const reportText = invOutcome.report ?? invOutcome.rawText;
            const errorMessage = invOutcome.ok
              ? null
              : (invOutcome.errorMessage ?? (!invOutcome.turnSettled ? 'investigation_turn_unsettled' : 'investigation_failed'));
            this.store.finishInvestigationCall({
              callId: invCallId,
              runId: input.runId,
              reportText,
              errorMessage,
              usage: invOutcome.usage ?? null,
              durationMs: Math.max(0, Date.now() - startedAt),
              clearInFlight: invOutcome.turnSettled,
            });
            return { invCallId, invOutcome };
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            // An uncaught throw from investigationRunner provides no settlement proof that
            // any child process actually exited; keep in_flight_attempt_id set and halt unsettled.
            this.store.finishInvestigationCall({
              callId: invCallId,
              runId: input.runId,
              reportText: null,
              errorMessage,
              durationMs: Math.max(0, Date.now() - startedAt),
              clearInFlight: false,
            });
            return {
              invCallId,
              invOutcome: {
                ok: false,
                report: null,
                rawText: null,
                errorMessage,
                turnSettled: false,
              },
            };
          }
        },
      );

      if (!invGatewayRes.allowed) {
        this.store.updateRunState({
          runId: input.runId,
          status: 'halted_budget',
          haltReason: invGatewayRes.reason,
          needsJevOnResume: true,
        });
        return { continueLoop: false, decision };
      }

      const { invCallId, invOutcome } = invGatewayRes.value;
      if (!invOutcome.turnSettled) {
        this.store.updateRunState({
          runId: input.runId,
          status: 'halted_unsettled',
          haltReason: invOutcome.errorMessage ?? 'investigation_turn_unsettled',
        });
        return { continueLoop: false, decision };
      }

      const nextPendingJev: PendingJevRequest = {
        ...input.request,
        // Preserve original trigger (e.g. `final_acceptance_review`) so allowed actions
        // like `approve_completion` are never stripped after a read-only investigation.
        trigger: input.request.trigger,
        parentCallId: invCallId,
        attemptCommitSha: input.worktree.getHeadSha(),
        changedPaths: input.worktree.getStatusChangedPaths(),
        directive: invOutcome.ok
          ? `Investigation ${invCallId} completed. Review the investigation report above and choose the next action.`
          : `Investigation ${invCallId} failed (${invOutcome.errorMessage ?? 'unknown_error'}). Review any raw output/error above and choose the next action.`,
      };
      return { continueLoop: true, decision, nextPendingJev };
    }

    if (decision.action === 'begin_execution') {
      let normalizedContract: TaskContract;
      try {
        normalizedContract = normalizeTaskContract(decision.contract);
      } catch (error) {
        const validationError = error instanceof Error ? error.message : String(error);
        this.store.recordJevDecision({
          ...baseCall,
          clearPendingAdvisor: false,
          restoreAction: 'none',
          restoredToSha: null,
        });
        const nextPendingJev: PendingJevRequest = {
          ...input.request,
          trigger: 'contract_validation_failed',
          parentCallId: outcome.callId,
          directive: `The proposed contract failed structural validation (${validationError}). Fix the contract format (ensure non-empty objective, at least one slice with verificationCommands or skipVerification: true) and return a valid action.`,
        };
        return { continueLoop: true, decision, nextPendingJev };
      }

      const firstSlice = normalizedContract.slices[0]!;
      const initialPrompt = renderRunContext({
        executionPhase: 'slice_execution',
        target: 'worker',
        contract: normalizedContract,
        activeSlice: firstSlice,
        completedSliceIds: [],
        startBaselineSha: run.startBaselineSha,
        verifiedCheckpointSha: run.verifiedCheckpointSha,
        conditionalNotes: run.conditionalNotes,
        directive: `Implement slice "${firstSlice.sliceId}": ${firstSlice.objective}`,
      });

      this.store.activatePreparationContract({
        runId: input.runId,
        contract: normalizedContract,
        callId: outcome.callId,
        decision: decision as unknown as Record<string, unknown>,
        lastJevReport,
        initialPrompt,
        usage: outcome.usage,
        durationMs: outcome.durationMs,
        clearPendingAdvisor: callRole === 'advisor',
      });

      // SOT §3.2: if preparation worktree had unrecorded changes and Jev chose to begin
      // execution, preserve them on the newly activated first slice before the worker runs.
      const dirtyPaths = input.worktree.getStatusChangedPaths();
      if (dirtyPaths.length > 0) {
        const postSnap = this.store.getRunSnapshot(input.runId);
        const attemptNumber = (postSnap?.attempts.length ?? 0) + 1;
        const attemptId = `${input.runId}-attempt-${attemptNumber}`;
        const committed = input.worktree.commitSettledAttempt({
          settled: true,
          sliceId: firstSlice.sliceId,
          attemptNumber,
          message: `relay(${input.runId}): preserved preparation worktree changes on begin_execution`,
        });
        this.store.recordAttempt({
          attemptId,
          runId: input.runId,
          sliceId: firstSlice.sliceId,
          attemptNumber,
          attemptKind: 'preserved_changes',
          invocationId: this.currentInvocationId,
          threadId: null,
          turnId: null,
          parentCommitSha: committed.parentCommitSha,
          attemptCommitSha: committed.attemptCommitSha,
          turnStatus: 'interrupted',
          turnSettled: true,
          changedPaths: committed.changedPaths,
          usage: null,
          executionError: null,
          signalStatus: 'missing',
          workerSignal: null,
          rawMessage: null,
        });
      }

      return { continueLoop: true, decision };
    }

    if (decision.action === 'approve_completion') {
      this.store.recordJevDecision({ ...baseCall, restoreAction: 'none', restoredToSha: null });

      const landingBlocker = observeLandingPrecondition(
        input.worktree,
        run.verifiedCheckpointSha,
      );
      if (landingBlocker) {
        this.store.updateRunState({
          runId: input.runId,
          status: 'paused_blocked',
          haltReason: landingBlocker,
        });
        return { continueLoop: false, decision };
      }

      const squash = input.worktree.squashCommitsForLanding({
        commitMessage: `feat(${requireContract(run).taskId}): ${requireContract(run).objective}`,
        landToTargetBranch: input.landToTargetBranch,
        targetBranch: run.targetBranch,
      });

      const activeThreadToArchive = run.activeThreadId ?? null;

      this.store.updateRunState({
        runId: input.runId,
        status: 'completed',
        haltReason: null,
        activeThreadId: null,
        finalCommitSha: squash.finalCommitSha,
        landed: squash.landed,
        landReason: squash.reason ?? null,
      });

      await this.archiveThreadBestEffort(activeThreadToArchive, input.worktree.worktreePath);

      return { continueLoop: false, decision };
    }

    if (decision.action === 'ask_user') {
      this.store.recordAskUserDecision({
        ...baseCall,
        restoreAction: 'none',
        restoredToSha: null,
        questionId: `${input.runId}-q-${crypto.randomUUID().slice(0, 8)}`,
        questionText: decision.question,
      });
      return { continueLoop: false, decision };
    }

    if (decision.action === 'pause_blocked') {
      this.store.recordJevDecision({ ...baseCall, restoreAction: 'none', restoredToSha: null });
      this.store.updateRunState({
        runId: input.runId,
        status: 'paused_blocked',
        haltReason: decision.reason,
      });
      return { continueLoop: false, decision };
    }

    const updatedNotes: ConditionalNote[] = decision.note
      ? [...run.conditionalNotes, decision.note]
      : [...run.conditionalNotes];

    const { snapshot: postPhaseSnapshot, targetSlice } = this.ensureWorkerExecutionPhase(
      snapshot,
      input.request.slice,
    );

    if (decision.action === 'continue_session') {
      this.store.recordJevDecision({ ...baseCall, restoreAction: 'keep', restoredToSha: null });
      const nextPrompt = renderRunContext({
        target: 'worker',
        contract: requireContract(run),
        activeSlice: targetSlice,
        completedSliceIds: completedSliceIdsOf(postPhaseSnapshot),
        startBaselineSha: run.startBaselineSha,
        verifiedCheckpointSha: run.verifiedCheckpointSha,
        lastAttemptCommitSha: input.request.attemptCommitSha,
        contextTokens: input.request.contextTokens,
        ...(input.request.independentBoundary !== undefined
          ? { independentBoundary: input.request.independentBoundary }
          : {}),
        executionError: input.request.executionError,
        rawWorkerMessage: input.request.rawWorkerMessage,
        changedPaths: input.request.changedPaths,
        mutatedPaths: input.request.mutatedPaths,
        verificationChecks: input.request.verificationChecks,
        conditionalNotes: updatedNotes,
        directive: decision.directive,
      });
      this.store.updateRunState({
        runId: input.runId,
        conditionalNotes: updatedNotes,
        pendingPrompt: nextPrompt,
      });
      return { continueLoop: true, decision };
    }

    // decision.action === 'new_session'
    let restoredToSha: string | null = null;
    if (decision.workspace === 'restore_checkpoint') {
      const restored = input.worktree.restoreToCheckpoint();
      restoredToSha = restored.restoredToSha;
    }

    this.store.recordJevDecision({ ...baseCall, restoreAction: decision.workspace, restoredToSha });

    const nextPrompt = renderRunContext({
      target: 'worker',
      contract: requireContract(run),
      activeSlice: targetSlice,
      completedSliceIds: completedSliceIdsOf(postPhaseSnapshot),
      startBaselineSha: run.startBaselineSha,
      verifiedCheckpointSha: run.verifiedCheckpointSha,
      lastAttemptCommitSha: input.request.attemptCommitSha,
      contextTokens: input.request.contextTokens,
      ...(input.request.independentBoundary !== undefined
        ? { independentBoundary: input.request.independentBoundary }
        : {}),
      executionError: input.request.executionError,
      rawWorkerMessage: input.request.rawWorkerMessage,
      changedPaths: decision.workspace === 'restore_checkpoint' ? [] : input.request.changedPaths,
      mutatedPaths: decision.workspace === 'restore_checkpoint' ? [] : input.request.mutatedPaths,
      verificationChecks: input.request.verificationChecks,
      conditionalNotes: updatedNotes,
      directive: decision.directive,
    });

    this.store.updateRunState({
      runId: input.runId,
      activeThreadId: null,
      conditionalNotes: updatedNotes,
      pendingPrompt: nextPrompt,
    });

    await this.archiveThreadBestEffort(run.activeThreadId, input.worktree.worktreePath);

    return { continueLoop: true, decision };
  }

  private async archiveThreadBestEffort(threadId: string | null, cwd: string): Promise<void> {
    if (!threadId || !this.adapter.archiveThread) return;
    try {
      await this.adapter.archiveThread(threadId, cwd);
    } catch {
      // Best-effort cleanup; archiving must never block run progress or completion.
    }
  }

  private ensureWorkerExecutionPhase(
    snapshot: RunSnapshot,
    preferredSlice: SliceDefinition | null,
  ): { snapshot: RunSnapshot; targetSlice: SliceDefinition | null } {
    const run = snapshot.run;
    const targetSlice = preferredSlice ?? requireContract(run).slices[requireContract(run).slices.length - 1] ?? null;
    if ((run.executionPhase === 'final_gate' || run.activeSliceId === null) && targetSlice) {
      this.store.reactivateSliceForFinalGateRecovery(run.runId, targetSlice.sliceId);
      return {
        snapshot: this.store.getRunSnapshot(run.runId) ?? snapshot,
        targetSlice,
      };
    }
    return { snapshot, targetSlice };
  }

  private buildResult(
    runId: string,
    workerTurnsExecuted: number,
    lastJevDecision: JevDecision | null,
  ): LoopRunResult {
    const snapshot = this.store.getRunSnapshot(runId);
    if (!snapshot) throw new Error(`run_not_found:${runId}`);
    return {
      runId,
      status: snapshot.run.status,
      haltReason: snapshot.run.haltReason,
      finalCommitSha: snapshot.run.finalCommitSha,
      landed: snapshot.run.landed,
      verifiedCheckpointSha: snapshot.run.verifiedCheckpointSha,
      workerTurnsExecuted,
      lastJevDecision,
      snapshot,
    };
  }
}
