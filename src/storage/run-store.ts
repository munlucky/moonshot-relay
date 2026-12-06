import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ConditionalNote } from '../contracts/policy.js';
import type { TaskContract } from '../contracts/task-contract.js';
import type {
  WorkerExecutionError,
  WorkerSignal,
  WorkerSignalParseStatus,
  WorkerTurnStatus,
  WorkerUsage,
} from '../contracts/worker-contract.js';

export type RunStatus =
  | 'running'
  | 'paused_clarification'
  | 'paused_blocked'
  | 'paused_judge_unavailable'
  | 'halted_unsettled'
  | 'halted_budget'
  | 'completed';

export type ExecutionPhase = 'slice_execution' | 'final_gate';
export type SliceStatus = 'pending' | 'active' | 'completed';
export type RestoreAction = 'none' | 'keep' | 'restore_checkpoint';
export type AgentKind = 'codex' | 'claude' | 'agy' | 'qwen' | 'ade';

export interface RunRecord {
  runId: string;
  repoRoot: string;
  contractDir: string | null;
  contract: TaskContract;
  targetBranch: string | null;
  worktreePath: string;
  runBranch: string;
  startBaselineSha: string;
  verifiedCheckpointSha: string | null;
  finalCommitSha: string | null;
  landed: boolean;
  landReason: string | null;
  executionPhase: ExecutionPhase;
  inFlightAttemptId: string | null;
  needsJevOnResume: boolean;
  lastJevReport: Record<string, unknown> | null;
  totalModelCalls: number;
  agent: AgentKind;
  model: string | null;
  effort: string | null;
  activeSliceId: string | null;
  activeThreadId: string | null;
  status: RunStatus;
  haltReason: string | null;
  pendingPrompt: string | null;
  conditionalNotes: ConditionalNote[];
  createdAt: string;
  updatedAt: string;
}

export interface SliceRecord {
  runId: string;
  sliceId: string;
  sequence: number;
  title: string;
  independentBoundary: boolean;
  status: SliceStatus;
  modelCalls: number;
  verifiedCommitSha: string | null;
  updatedAt: string;
}

export interface AttemptRecord {
  attemptId: string;
  runId: string;
  sliceId: string;
  attemptNumber: number;
  facts: {
    threadId: string | null;
    turnId: string | null;
    parentCommitSha: string | null;
    attemptCommitSha: string | null;
    turnStatus: WorkerTurnStatus;
    turnSettled: boolean;
    changedPaths: string[];
    mutatedPaths: string[];
    usage: WorkerUsage | null;
    executionError: WorkerExecutionError | null;
  };
  signals: {
    signalStatus: WorkerSignalParseStatus;
    workerSignal: WorkerSignal | null;
    rawMessage: string | null;
    jevDecision: Record<string, unknown> | null;
    restoreAction: RestoreAction;
    restoredToSha: string | null;
  };
  createdAt: string;
}

export interface VerificationRecord {
  verificationId: string;
  runId: string;
  sliceId: string;
  attemptId: string;
  phase: 'slice' | 'final_gate';
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  processSettled: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  passed: boolean;
  createdAt: string;
}

export interface RunSnapshot {
  run: RunRecord;
  slices: SliceRecord[];
  attempts: AttemptRecord[];
  verifications: VerificationRecord[];
}

export interface CreateRunInput {
  runId: string;
  repoRoot: string;
  contractDir: string | null;
  contract: TaskContract;
  targetBranch: string | null;
  worktreePath: string;
  runBranch: string;
  startBaselineSha: string;
  initialPrompt: string;
  agent?: AgentKind;
  model?: string | null;
  effort?: string | null;
}

export interface RecordAttemptInput {
  attemptId: string;
  runId: string;
  sliceId: string;
  attemptNumber: number;
  threadId: string | null;
  turnId: string | null;
  parentCommitSha: string | null;
  attemptCommitSha: string | null;
  turnStatus: WorkerTurnStatus;
  turnSettled: boolean;
  changedPaths: string[];
  usage: WorkerUsage | null;
  executionError: WorkerExecutionError | null;
  signalStatus: WorkerSignalParseStatus;
  workerSignal: WorkerSignal | null;
  rawMessage: string | null;
  clearInFlight?: boolean;
}

export interface RecordVerificationInput {
  verificationId: string;
  runId: string;
  sliceId: string;
  attemptId: string;
  phase: 'slice' | 'final_gate';
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  processSettled: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  passed: boolean;
}

type SqlRow = Record<string, unknown>;

const nowIso = (): string => new Date().toISOString();

const parseJson = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  return JSON.parse(raw) as T;
};

const strOrNull = (value: unknown): string | null => (
  typeof value === 'string' && value.length > 0 ? value : null
);

export class RunStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        repo_root TEXT NOT NULL,
        contract_dir TEXT,
        contract_json TEXT NOT NULL,
        target_branch TEXT,
        worktree_path TEXT NOT NULL,
        run_branch TEXT NOT NULL,
        start_baseline_sha TEXT NOT NULL,
        verified_checkpoint_sha TEXT,
        final_commit_sha TEXT,
        landed INTEGER NOT NULL DEFAULT 0,
        land_reason TEXT,
        execution_phase TEXT NOT NULL DEFAULT 'slice_execution',
        in_flight_attempt_id TEXT,
        needs_jev_on_resume INTEGER NOT NULL DEFAULT 0,
        last_jev_report_json TEXT,
        total_model_calls INTEGER NOT NULL DEFAULT 0,
        agent TEXT NOT NULL DEFAULT 'codex',
        model TEXT,
        effort TEXT,
        active_slice_id TEXT,
        active_thread_id TEXT,
        status TEXT NOT NULL,
        halt_reason TEXT,
        pending_prompt TEXT,
        conditional_notes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS slices (
        run_id TEXT NOT NULL,
        slice_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        title TEXT NOT NULL,
        independent_boundary INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        model_calls INTEGER NOT NULL DEFAULT 0,
        verified_commit_sha TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, slice_id),
        FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        slice_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        thread_id TEXT,
        turn_id TEXT,
        parent_commit_sha TEXT,
        attempt_commit_sha TEXT,
        turn_status TEXT NOT NULL,
        turn_settled INTEGER NOT NULL,
        changed_paths_json TEXT NOT NULL DEFAULT '[]',
        mutated_paths_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        execution_error_json TEXT,
        signal_status TEXT NOT NULL,
        worker_signal_json TEXT,
        raw_message TEXT,
        jev_decision_json TEXT,
        restore_action TEXT NOT NULL DEFAULT 'none',
        restored_to_sha TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS verifications (
        verification_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        slice_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        command TEXT NOT NULL,
        exit_code INTEGER,
        timed_out INTEGER NOT NULL DEFAULT 0,
        process_settled INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        stdout_excerpt TEXT NOT NULL DEFAULT '',
        stderr_excerpt TEXT NOT NULL DEFAULT '',
        passed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE,
        FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id) ON DELETE CASCADE
      );
    `);

    const runCols = this.db.prepare('PRAGMA table_info(runs)').all() as SqlRow[];
    if (!runCols.some((c) => String(c.name) === 'agent')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN agent TEXT NOT NULL DEFAULT 'codex';");
    }
  }

  private runTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw error;
    }
  }

  createRun(input: CreateRunInput): RunSnapshot {
    const timestamp = nowIso();
    const firstSliceId = input.contract.slices[0]?.sliceId ?? null;

    this.runTransaction(() => {
      this.db.prepare(`
        INSERT INTO runs (
          run_id, repo_root, contract_dir, contract_json, target_branch,
          worktree_path, run_branch, start_baseline_sha, verified_checkpoint_sha,
          final_commit_sha, landed, land_reason, execution_phase, in_flight_attempt_id,
          needs_jev_on_resume, last_jev_report_json, total_model_calls,
          agent, model, effort, active_slice_id, active_thread_id, status,
          halt_reason, pending_prompt, conditional_notes_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, 'slice_execution', NULL, 0, NULL, 0, ?, ?, ?, ?, NULL, 'running', NULL, ?, '[]', ?, ?)
      `).run(
        input.runId,
        input.repoRoot,
        input.contractDir,
        JSON.stringify(input.contract),
        input.targetBranch,
        input.worktreePath,
        input.runBranch,
        input.startBaselineSha,
        input.agent ?? 'codex',
        input.model ?? null,
        input.effort ?? null,
        firstSliceId,
        input.initialPrompt,
        timestamp,
        timestamp,
      );

      const insertSlice = this.db.prepare(`
        INSERT INTO slices (
          run_id, slice_id, sequence, title, independent_boundary,
          status, model_calls, verified_commit_sha, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)
      `);

      for (const slice of input.contract.slices) {
        insertSlice.run(
          input.runId,
          slice.sliceId,
          slice.sequence,
          slice.title,
          slice.independentBoundary ? 1 : 0,
          slice.sliceId === firstSliceId ? 'active' : 'pending',
          timestamp,
        );
      }
    });

    const snapshot = this.getRunSnapshot(input.runId);
    if (!snapshot) throw new Error(`run_create_failed:${input.runId}`);
    return snapshot;
  }

  setInFlightAttempt(runId: string, attemptId: string | null): void {
    this.db.prepare(`
      UPDATE runs SET in_flight_attempt_id = ?, updated_at = ? WHERE run_id = ?
    `).run(attemptId, nowIso(), runId);
  }

  getModelCallCounts(runId: string, sliceId: string | null): { totalModelCalls: number; sliceModelCalls: number } {
    const runRow = this.db.prepare(
      'SELECT total_model_calls FROM runs WHERE run_id = ?',
    ).get(runId) as SqlRow | undefined;
    if (!runRow) throw new Error(`run_not_found:${runId}`);
    const totalModelCalls = Number(runRow.total_model_calls ?? 0);

    let sliceModelCalls = 0;
    if (sliceId) {
      const sliceRow = this.db.prepare(
        'SELECT model_calls FROM slices WHERE run_id = ? AND slice_id = ?',
      ).get(runId, sliceId) as SqlRow | undefined;
      sliceModelCalls = Number(sliceRow?.model_calls ?? 0);
    }
    return { totalModelCalls, sliceModelCalls };
  }

  incrementModelCall(runId: string, sliceId: string | null): { totalModelCalls: number; sliceModelCalls: number } {
    const timestamp = nowIso();
    return this.runTransaction(() => {
      this.db.prepare(`
        UPDATE runs SET total_model_calls = total_model_calls + 1, updated_at = ? WHERE run_id = ?
      `).run(timestamp, runId);

      if (sliceId) {
        this.db.prepare(`
          UPDATE slices SET model_calls = model_calls + 1, updated_at = ? WHERE run_id = ? AND slice_id = ?
        `).run(timestamp, runId, sliceId);
      }

      return this.getModelCallCounts(runId, sliceId);
    });
  }

  recordAttempt(input: RecordAttemptInput): void {
    const timestamp = nowIso();
    const shouldClear = input.clearInFlight !== false;
    this.runTransaction(() => {
      this.db.prepare(`
        INSERT INTO attempts (
          attempt_id, run_id, slice_id, attempt_number, thread_id, turn_id,
          parent_commit_sha, attempt_commit_sha, turn_status, turn_settled,
          changed_paths_json, mutated_paths_json, usage_json, execution_error_json,
          signal_status, worker_signal_json, raw_message, jev_decision_json,
          restore_action, restored_to_sha, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, NULL, 'none', NULL, ?)
      `).run(
        input.attemptId,
        input.runId,
        input.sliceId,
        input.attemptNumber,
        input.threadId,
        input.turnId,
        input.parentCommitSha,
        input.attemptCommitSha,
        input.turnStatus,
        input.turnSettled ? 1 : 0,
        JSON.stringify(input.changedPaths),
        input.usage ? JSON.stringify(input.usage) : null,
        input.executionError ? JSON.stringify(input.executionError) : null,
        input.signalStatus,
        input.workerSignal ? JSON.stringify(input.workerSignal) : null,
        input.rawMessage,
        timestamp,
      );

      if (shouldClear) {
        this.db.prepare(
          'UPDATE runs SET in_flight_attempt_id = NULL, updated_at = ? WHERE run_id = ?',
        ).run(timestamp, input.runId);
      }
    });
  }

  updateAttemptMutatedPaths(attemptId: string, mutatedPaths: readonly string[]): void {
    this.db.prepare(`
      UPDATE attempts SET mutated_paths_json = ? WHERE attempt_id = ?
    `).run(JSON.stringify([...mutatedPaths]), attemptId);
  }

  updateAttemptJevDecision(input: {
    attemptId: string;
    jevDecision: Record<string, unknown>;
    restoreAction: RestoreAction;
    restoredToSha: string | null;
  }): void {
    this.db.prepare(`
      UPDATE attempts
      SET jev_decision_json = ?, restore_action = ?, restored_to_sha = ?
      WHERE attempt_id = ?
    `).run(
      JSON.stringify(input.jevDecision),
      input.restoreAction,
      input.restoredToSha,
      input.attemptId,
    );
  }

  recordVerifications(records: readonly RecordVerificationInput[]): void {
    if (records.length === 0) return;
    const timestamp = nowIso();
    this.runTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO verifications (
          verification_id, run_id, slice_id, attempt_id, phase, command,
          exit_code, timed_out, process_settled, duration_ms, stdout_excerpt, stderr_excerpt,
          passed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of records) {
        stmt.run(
          item.verificationId,
          item.runId,
          item.sliceId,
          item.attemptId,
          item.phase,
          item.command,
          item.exitCode,
          item.timedOut ? 1 : 0,
          item.processSettled ? 1 : 0,
          item.durationMs,
          item.stdoutExcerpt,
          item.stderrExcerpt,
          item.passed ? 1 : 0,
          timestamp,
        );
      }
    });
  }

  markSliceCompleted(input: {
    runId: string;
    sliceId: string;
    verifiedCommitSha: string;
    nextSliceId: string | null;
  }): void {
    const timestamp = nowIso();
    const nextPhase: ExecutionPhase = input.nextSliceId ? 'slice_execution' : 'final_gate';
    this.runTransaction(() => {
      this.db.prepare(`
        UPDATE slices
        SET status = 'completed', verified_commit_sha = ?, updated_at = ?
        WHERE run_id = ? AND slice_id = ?
      `).run(input.verifiedCommitSha, timestamp, input.runId, input.sliceId);

      if (input.nextSliceId) {
        this.db.prepare(`
          UPDATE slices
          SET status = 'active', updated_at = ?
          WHERE run_id = ? AND slice_id = ?
        `).run(timestamp, input.runId, input.nextSliceId);
      }

      this.db.prepare(`
        UPDATE runs
        SET verified_checkpoint_sha = ?, active_slice_id = ?, execution_phase = ?, updated_at = ?
        WHERE run_id = ?
      `).run(input.verifiedCommitSha, input.nextSliceId, nextPhase, timestamp, input.runId);
    });
  }

  reactivateSliceForFinalGateRecovery(runId: string, sliceId: string): void {
    const timestamp = nowIso();
    this.runTransaction(() => {
      this.db.prepare(`
        UPDATE slices SET status = 'active', updated_at = ? WHERE run_id = ? AND slice_id = ?
      `).run(timestamp, runId, sliceId);
      this.db.prepare(`
        UPDATE runs SET active_slice_id = ?, execution_phase = 'slice_execution', updated_at = ? WHERE run_id = ?
      `).run(sliceId, timestamp, runId);
    });
  }

  updateRunState(input: {
    runId: string;
    status?: RunStatus;
    haltReason?: string | null;
    executionPhase?: ExecutionPhase;
    inFlightAttemptId?: string | null;
    needsJevOnResume?: boolean;
    lastJevReport?: Record<string, unknown> | null;
    activeThreadId?: string | null;
    pendingPrompt?: string | null;
    finalCommitSha?: string | null;
    verifiedCheckpointSha?: string | null;
    landed?: boolean;
    landReason?: string | null;
    model?: string | null;
    effort?: string | null;
    conditionalNotes?: ConditionalNote[];
  }): void {
    const current = this.getRun(input.runId);
    if (!current) throw new Error(`run_not_found:${input.runId}`);
    const timestamp = nowIso();
    const lastJevReport = input.lastJevReport !== undefined ? input.lastJevReport : current.lastJevReport;
    this.db.prepare(`
      UPDATE runs
      SET status = ?,
          halt_reason = ?,
          execution_phase = ?,
          in_flight_attempt_id = ?,
          needs_jev_on_resume = ?,
          last_jev_report_json = ?,
          active_thread_id = ?,
          pending_prompt = ?,
          final_commit_sha = ?,
          verified_checkpoint_sha = ?,
          landed = ?,
          land_reason = ?,
          model = ?,
          effort = ?,
          conditional_notes_json = ?,
          updated_at = ?
      WHERE run_id = ?
    `).run(
      input.status ?? current.status,
      input.haltReason !== undefined ? input.haltReason : current.haltReason,
      input.executionPhase ?? current.executionPhase,
      input.inFlightAttemptId !== undefined ? input.inFlightAttemptId : current.inFlightAttemptId,
      (input.needsJevOnResume !== undefined ? input.needsJevOnResume : current.needsJevOnResume) ? 1 : 0,
      lastJevReport ? JSON.stringify(lastJevReport) : null,
      input.activeThreadId !== undefined ? input.activeThreadId : current.activeThreadId,
      input.pendingPrompt !== undefined ? input.pendingPrompt : current.pendingPrompt,
      input.finalCommitSha !== undefined ? input.finalCommitSha : current.finalCommitSha,
      input.verifiedCheckpointSha !== undefined ? input.verifiedCheckpointSha : current.verifiedCheckpointSha,
      (input.landed !== undefined ? input.landed : current.landed) ? 1 : 0,
      input.landReason !== undefined ? input.landReason : current.landReason,
      input.model !== undefined ? input.model : current.model,
      input.effort !== undefined ? input.effort : current.effort,
      JSON.stringify(input.conditionalNotes ?? current.conditionalNotes),
      timestamp,
      input.runId,
    );
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as SqlRow | undefined;
    if (!row) return null;
    return this.mapRunRow(row);
  }

  listRuns(): RunRecord[] {
    const rows = this.db.prepare('SELECT * FROM runs ORDER BY updated_at DESC').all() as SqlRow[];
    return rows.map((row) => this.mapRunRow(row));
  }

  getRunSnapshot(runId: string): RunSnapshot | null {
    const run = this.getRun(runId);
    if (!run) return null;

    const sliceRows = this.db.prepare(
      'SELECT * FROM slices WHERE run_id = ? ORDER BY sequence ASC',
    ).all(runId) as SqlRow[];
    const attemptRows = this.db.prepare(
      'SELECT * FROM attempts WHERE run_id = ? ORDER BY attempt_number ASC',
    ).all(runId) as SqlRow[];
    const verificationRows = this.db.prepare(
      'SELECT * FROM verifications WHERE run_id = ? ORDER BY created_at ASC',
    ).all(runId) as SqlRow[];

    return {
      run,
      slices: sliceRows.map((row) => ({
        runId: String(row.run_id),
        sliceId: String(row.slice_id),
        sequence: Number(row.sequence),
        title: String(row.title),
        independentBoundary: Number(row.independent_boundary) === 1,
        status: String(row.status) as SliceStatus,
        modelCalls: Number(row.model_calls ?? 0),
        verifiedCommitSha: strOrNull(row.verified_commit_sha),
        updatedAt: String(row.updated_at),
      })),
      attempts: attemptRows.map((row) => ({
        attemptId: String(row.attempt_id),
        runId: String(row.run_id),
        sliceId: String(row.slice_id),
        attemptNumber: Number(row.attempt_number),
        facts: {
          threadId: strOrNull(row.thread_id),
          turnId: strOrNull(row.turn_id),
          parentCommitSha: strOrNull(row.parent_commit_sha),
          attemptCommitSha: strOrNull(row.attempt_commit_sha),
          turnStatus: String(row.turn_status) as WorkerTurnStatus,
          turnSettled: Number(row.turn_settled) === 1,
          changedPaths: parseJson<string[]>(row.changed_paths_json, []),
          mutatedPaths: parseJson<string[]>(row.mutated_paths_json, []),
          usage: parseJson<WorkerUsage | null>(row.usage_json, null),
          executionError: parseJson<WorkerExecutionError | null>(row.execution_error_json, null),
        },
        signals: {
          signalStatus: String(row.signal_status) as WorkerSignalParseStatus,
          workerSignal: parseJson<WorkerSignal | null>(row.worker_signal_json, null),
          rawMessage: strOrNull(row.raw_message),
          jevDecision: parseJson<Record<string, unknown> | null>(row.jev_decision_json, null),
          restoreAction: String(row.restore_action) as RestoreAction,
          restoredToSha: strOrNull(row.restored_to_sha),
        },
        createdAt: String(row.created_at),
      })),
      verifications: verificationRows.map((row) => ({
        verificationId: String(row.verification_id),
        runId: String(row.run_id),
        sliceId: String(row.slice_id),
        attemptId: String(row.attempt_id),
        phase: String(row.phase) as 'slice' | 'final_gate',
        command: String(row.command),
        exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
        timedOut: Number(row.timed_out) === 1,
        processSettled: row.process_settled === undefined ? true : Number(row.process_settled) === 1,
        durationMs: Number(row.duration_ms),
        stdoutExcerpt: String(row.stdout_excerpt ?? ''),
        stderrExcerpt: String(row.stderr_excerpt ?? ''),
        passed: Number(row.passed) === 1,
        createdAt: String(row.created_at),
      })),
    };
  }

  close(): void {
    this.db.close();
  }

  private mapRunRow(row: SqlRow): RunRecord {
    return {
      runId: String(row.run_id),
      repoRoot: String(row.repo_root),
      contractDir: strOrNull(row.contract_dir),
      contract: parseJson<TaskContract>(row.contract_json, {
        taskId: 'unknown',
        objective: '',
        acceptanceCriteria: [],
        constraints: [],
        nonGoals: [],
        slices: [],
        finalGateCommands: [],
        finalGateSkipVerification: true,
      }),
      targetBranch: strOrNull(row.target_branch),
      worktreePath: String(row.worktree_path),
      runBranch: String(row.run_branch),
      startBaselineSha: String(row.start_baseline_sha),
      verifiedCheckpointSha: strOrNull(row.verified_checkpoint_sha),
      finalCommitSha: strOrNull(row.final_commit_sha),
      landed: Number(row.landed ?? 0) === 1,
      landReason: strOrNull(row.land_reason),
      executionPhase: (strOrNull(row.execution_phase) ?? 'slice_execution') as ExecutionPhase,
      inFlightAttemptId: strOrNull(row.in_flight_attempt_id),
      needsJevOnResume: Number(row.needs_jev_on_resume ?? 0) === 1,
      lastJevReport: parseJson<Record<string, unknown> | null>(row.last_jev_report_json, null),
      totalModelCalls: Number(row.total_model_calls ?? 0),
      agent: (strOrNull(row.agent) ?? 'codex') as AgentKind,
      model: strOrNull(row.model),
      effort: strOrNull(row.effort),
      activeSliceId: strOrNull(row.active_slice_id),
      activeThreadId: strOrNull(row.active_thread_id),
      status: String(row.status) as RunStatus,
      haltReason: strOrNull(row.halt_reason),
      pendingPrompt: strOrNull(row.pending_prompt),
      conditionalNotes: parseJson<ConditionalNote[]>(row.conditional_notes_json, []),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
