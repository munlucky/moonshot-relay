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

export type ExecutionPhase = 'preparation' | 'slice_execution' | 'final_gate';
export type SliceStatus = 'pending' | 'active' | 'completed';
export type RestoreAction = 'none' | 'keep' | 'restore_checkpoint';
export type AgentKind = 'codex' | 'claude' | 'agy' | 'qwen' | 'ade';
export type DecisionCallRole = 'jev' | 'advisor' | 'investigation';
export type AttemptKind = 'worker_turn' | 'preserved_changes' | 'legacy_unknown';
export type InvocationKind = 'run' | 'resume';

export interface RunInvocationRecord {
  invocationId: string;
  runId: string;
  kind: InvocationKind;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  windowCallsUsed: number | null;
  windowMaxCalls: number | null;
  endPhase: ExecutionPhase | null;
  endStatus: RunStatus | null;
  haltReason: string | null;
  observedError: string | null;
  modelBlockedReason: string | null;
  settled: boolean | null;
}

export interface RoleModelConfig {
  workerModel?: string | null;
  workerEffort?: string | null;
  jevModel?: string | null;
  jevEffort?: string | null;
  advisorModel?: string | null;
  advisorEffort?: string | null;
}

export interface RunRecord {
  runId: string;
  repoRoot: string;
  contractDir: string | null;
  contract: TaskContract | null;
  draftContract: TaskContract | null;
  requestText: string | null;
  requestSource: string | null;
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
  roleModels: RoleModelConfig | null;
  activeSliceId: string | null;
  activeThreadId: string | null;
  status: RunStatus;
  haltReason: string | null;
  pendingPrompt: string | null;
  pendingQuestionId: string | null;
  pendingAdvisorQuestion: string | null;
  pendingAdvisorParentCallId: string | null;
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
  attemptKind: AttemptKind;
  invocationId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  promptChars: number | null;
  contractChars: number | null;
  durationMs: number | null;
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
  invocationId: string | null;
  commandIndex: number | null;
  phase: 'slice' | 'final_gate';
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  processSettled: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  stdoutLogPath: string | null;
  stderrLogPath: string | null;
  stdoutFileTruncated: boolean;
  stderrFileTruncated: boolean;
  logPersistError: string | null;
  passed: boolean;
  createdAt: string;
}

export interface ClarificationQuestionRecord {
  questionId: string;
  runId: string;
  sourceAttemptId: string | null;
  sourceCallId: string | null;
  questionText: string;
  answerText: string | null;
  answeredAt: string | null;
  createdAt: string;
}

export interface DecisionCallRecord {
  callId: string;
  runId: string;
  kind: string;
  role: DecisionCallRole;
  invocationId: string | null;
  sourceAttemptId: string | null;
  parentCallId: string | null;
  trigger: string;
  model: string | null;
  effort: string | null;
  decisionJson: Record<string, unknown> | null;
  reportText: string | null;
  usage: WorkerUsage | null;
  errorMessage: string | null;
  startedAt: string | null;
  endedAt: string | null;
  promptChars: number | null;
  contractChars: number | null;
  durationMs: number | null;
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
  contract?: TaskContract | null;
  draftContract?: TaskContract | null;
  requestText?: string | null;
  requestSource?: string | null;
  executionPhase?: ExecutionPhase;
  targetBranch: string | null;
  worktreePath: string;
  runBranch: string;
  startBaselineSha: string;
  initialPrompt?: string | null;
  agent?: AgentKind;
  model?: string | null;
  effort?: string | null;
  roleModels?: RoleModelConfig | null;
}

export interface RecordAttemptInput {
  attemptId: string;
  runId: string;
  sliceId: string;
  attemptNumber: number;
  attemptKind?: AttemptKind;
  invocationId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  promptChars?: number | null;
  contractChars?: number | null;
  durationMs?: number | null;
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

export interface PrepareWorkerAttemptInput {
  attemptId: string;
  runId: string;
  sliceId: string;
  attemptNumber: number;
  invocationId?: string | null;
  threadId: string | null;
  promptChars?: number | null;
  contractChars?: number | null;
}

export interface FinishWorkerAttemptInput {
  attemptId: string;
  runId: string;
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
  promptChars?: number | null;
  contractChars?: number | null;
  durationMs?: number | null;
  clearInFlight?: boolean;
}

export interface RecordVerificationInput {
  verificationId: string;
  runId: string;
  sliceId: string;
  attemptId: string;
  invocationId?: string | null;
  commandIndex?: number | null;
  phase: 'slice' | 'final_gate';
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  processSettled: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  stdoutLogPath?: string | null;
  stderrLogPath?: string | null;
  stdoutFileTruncated?: boolean;
  stderrFileTruncated?: boolean;
  logPersistError?: string | null;
  passed: boolean;
}

export interface PrepareJevCallInput {
  callId: string;
  runId: string;
  role?: DecisionCallRole;
  invocationId?: string | null;
  sourceAttemptId: string | null;
  parentCallId: string | null;
  trigger: string;
  model: string | null;
  effort: string | null;
  promptChars?: number | null;
  contractChars?: number | null;
}

export interface RecordJevDecisionInput {
  callId: string;
  runId: string;
  sourceAttemptId: string | null;
  decision: Record<string, unknown>;
  lastJevReport: Record<string, unknown>;
  restoreAction: RestoreAction;
  restoredToSha: string | null;
  usage?: WorkerUsage | null;
  durationMs?: number | null;
  clearPendingAdvisor?: boolean;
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

export function requireContract(run: RunRecord): TaskContract {
  if (!run.contract) throw new Error(`run_has_no_contract:${run.runId}`);
  return run.contract;
}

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
    const v = Number((this.db.prepare('PRAGMA user_version').get() as SqlRow).user_version ?? 0);
    if (v < 1) this.migrate0to1();
    if (v < 2) this.migrate1to2();
    if (v < 3) this.migrate2to3();
    if (v < 4) this.migrate3to4();
    if (v < 5) this.migrate4to5();
    if (v < 6) this.migrate5to6();
  }

  private migrate0to1(): void {
    const tableExists = !!this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'"
    ).get();

    const RUNS_COLS = `run_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, contract_dir TEXT,
      contract_json TEXT, target_branch TEXT, worktree_path TEXT NOT NULL,
      run_branch TEXT NOT NULL, start_baseline_sha TEXT NOT NULL,
      verified_checkpoint_sha TEXT, final_commit_sha TEXT,
      landed INTEGER NOT NULL DEFAULT 0, land_reason TEXT,
      execution_phase TEXT NOT NULL DEFAULT 'slice_execution', in_flight_attempt_id TEXT,
      needs_jev_on_resume INTEGER NOT NULL DEFAULT 0, last_jev_report_json TEXT,
      total_model_calls INTEGER NOT NULL DEFAULT 0, agent TEXT NOT NULL DEFAULT 'codex',
      model TEXT, effort TEXT, active_slice_id TEXT, active_thread_id TEXT,
      status TEXT NOT NULL, halt_reason TEXT, pending_prompt TEXT,
      pending_question_id TEXT, conditional_notes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL`;

    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (tableExists) {
          const cols = this.db.prepare('PRAGMA table_info(runs)').all() as SqlRow[];
          const hasAgent = cols.some((c) => String(c.name) === 'agent');
          this.db.exec(`CREATE TABLE runs_new (${RUNS_COLS})`);
          this.db.exec(`
            INSERT INTO runs_new (run_id,repo_root,contract_dir,contract_json,target_branch,
              worktree_path,run_branch,start_baseline_sha,verified_checkpoint_sha,final_commit_sha,
              landed,land_reason,execution_phase,in_flight_attempt_id,needs_jev_on_resume,
              last_jev_report_json,total_model_calls,agent,model,effort,active_slice_id,
              active_thread_id,status,halt_reason,pending_prompt,pending_question_id,
              conditional_notes_json,created_at,updated_at)
            SELECT run_id,repo_root,contract_dir,contract_json,target_branch,
              worktree_path,run_branch,start_baseline_sha,verified_checkpoint_sha,final_commit_sha,
              landed,land_reason,execution_phase,in_flight_attempt_id,needs_jev_on_resume,
              last_jev_report_json,total_model_calls,
              ${hasAgent ? 'agent' : "'codex'"},model,effort,active_slice_id,
              active_thread_id,status,halt_reason,pending_prompt,NULL,
              COALESCE(conditional_notes_json,'[]'),created_at,updated_at
            FROM runs
          `);
          this.db.exec('DROP TABLE runs');
          this.db.exec('ALTER TABLE runs_new RENAME TO runs');
        } else {
          this.db.exec(`CREATE TABLE runs (${RUNS_COLS})`);
        }

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS slices (
            run_id TEXT NOT NULL, slice_id TEXT NOT NULL, sequence INTEGER NOT NULL,
            title TEXT NOT NULL, independent_boundary INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
            verified_commit_sha TEXT, updated_at TEXT NOT NULL,
            PRIMARY KEY (run_id, slice_id),
            FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS attempts (
            attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
            attempt_number INTEGER NOT NULL, thread_id TEXT, turn_id TEXT,
            parent_commit_sha TEXT, attempt_commit_sha TEXT,
            turn_status TEXT NOT NULL, turn_settled INTEGER NOT NULL,
            changed_paths_json TEXT NOT NULL DEFAULT '[]',
            mutated_paths_json TEXT NOT NULL DEFAULT '[]',
            usage_json TEXT, execution_error_json TEXT, signal_status TEXT NOT NULL,
            worker_signal_json TEXT, raw_message TEXT, jev_decision_json TEXT,
            restore_action TEXT NOT NULL DEFAULT 'none', restored_to_sha TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS verifications (
            verification_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
            slice_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
            phase TEXT NOT NULL, command TEXT NOT NULL, exit_code INTEGER,
            timed_out INTEGER NOT NULL DEFAULT 0, process_settled INTEGER NOT NULL DEFAULT 1,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            stdout_excerpt TEXT NOT NULL DEFAULT '', stderr_excerpt TEXT NOT NULL DEFAULT '',
            passed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
            FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE,
            FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS clarification_questions (
            question_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
            source_attempt_id TEXT, source_call_id TEXT,
            question_text TEXT NOT NULL, answer_text TEXT, answered_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
          )
        `);

        if (tableExists) {
          const pausedRuns = this.db.prepare(
            `SELECT run_id, pending_prompt FROM runs
             WHERE status = 'paused_clarification' AND pending_prompt IS NOT NULL`
          ).all() as SqlRow[];
          if (pausedRuns.length > 0) {
            const insertQ = this.db.prepare(
              `INSERT INTO clarification_questions
               (question_id,run_id,source_attempt_id,source_call_id,question_text,created_at)
               VALUES (?,?,?,NULL,?,?)`
            );
            const findAttempt = this.db.prepare(
              `SELECT attempt_id FROM attempts WHERE run_id = ? ORDER BY attempt_number DESC LIMIT 1`
            );
            const updRun = this.db.prepare(
              `UPDATE runs SET pending_question_id = ?, pending_prompt = NULL WHERE run_id = ?`
            );
            for (const r of pausedRuns) {
              const runId = String(r.run_id);
              const qId = `migrated-q-${runId}`;
              const src = findAttempt.get(runId) as SqlRow | undefined;
              const srcAttemptId = src?.attempt_id !== undefined ? String(src.attempt_id) : null;
              insertQ.run(qId, runId, srcAttemptId, String(r.pending_prompt), nowIso());
              updRun.run(qId, runId);
            }
          }
        }

        const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
        if (fkIssues.length > 0) {
          throw new Error(`migration_v1_fk_violation:${JSON.stringify(fkIssues[0])}`);
        }
        this.db.exec('PRAGMA user_version = 1');
        this.db.exec('COMMIT');
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore if already rolled back */ }
        throw error;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  private migrate1to2(): void {
    const ATTEMPTS_COLS = `attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, slice_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL, thread_id TEXT, turn_id TEXT,
      parent_commit_sha TEXT, attempt_commit_sha TEXT,
      turn_status TEXT NOT NULL, turn_settled INTEGER NOT NULL,
      changed_paths_json TEXT NOT NULL DEFAULT '[]',
      mutated_paths_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT, execution_error_json TEXT, signal_status TEXT NOT NULL,
      worker_signal_json TEXT, raw_message TEXT,
      restore_action TEXT NOT NULL DEFAULT 'none', restored_to_sha TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE`;

    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS decision_calls (
            call_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'jev',
            source_attempt_id TEXT,
            parent_call_id TEXT,
            trigger TEXT NOT NULL,
            model TEXT,
            effort TEXT,
            decision_json TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
          )
        `);

        // Carry existing Jev decisions into the new single authority before the column
        // that held them is dropped. source_attempt_id keeps the original link, so resume
        // point selection still finds the attempt each decision was judged on. Past call
        // chains were never recorded, so parent_call_id stays NULL rather than guessed.
        this.db.exec(`
          INSERT INTO decision_calls (call_id,run_id,kind,source_attempt_id,parent_call_id,
            trigger,model,effort,decision_json,created_at)
          SELECT 'call-migrated-' || attempt_id, run_id, 'jev', attempt_id, NULL,
            'migrated_legacy_decision', NULL, NULL, jev_decision_json, created_at
          FROM attempts
          WHERE jev_decision_json IS NOT NULL
        `);

        this.db.exec(`CREATE TABLE attempts_new (${ATTEMPTS_COLS})`);
        this.db.exec(`
          INSERT INTO attempts_new (attempt_id,run_id,slice_id,attempt_number,thread_id,turn_id,
            parent_commit_sha,attempt_commit_sha,turn_status,turn_settled,changed_paths_json,
            mutated_paths_json,usage_json,execution_error_json,signal_status,worker_signal_json,
            raw_message,restore_action,restored_to_sha,created_at)
          SELECT attempt_id,run_id,slice_id,attempt_number,thread_id,turn_id,
            parent_commit_sha,attempt_commit_sha,turn_status,turn_settled,changed_paths_json,
            mutated_paths_json,usage_json,execution_error_json,signal_status,worker_signal_json,
            raw_message,restore_action,restored_to_sha,created_at
          FROM attempts
        `);
        this.db.exec('DROP TABLE attempts');
        this.db.exec('ALTER TABLE attempts_new RENAME TO attempts');

        const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
        if (fkIssues.length > 0) {
          throw new Error(`migration_v2_fk_violation:${JSON.stringify(fkIssues[0])}`);
        }
        this.db.exec('PRAGMA user_version = 2');
        this.db.exec('COMMIT');
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  private migrate2to3(): void {
    this.runTransaction(() => {
      const runCols = new Set(
        (this.db.prepare('PRAGMA table_info(runs)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (!runCols.has('request_text')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN request_text TEXT');
      }
      if (!runCols.has('request_source')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN request_source TEXT');
      }
      if (!runCols.has('draft_contract_json')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN draft_contract_json TEXT');
      }
      const callCols = new Set(
        (this.db.prepare('PRAGMA table_info(decision_calls)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (!callCols.has('report_text')) {
        this.db.exec('ALTER TABLE decision_calls ADD COLUMN report_text TEXT');
      }
      const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
      if (fkIssues.length > 0) {
        throw new Error(`migration_v3_fk_violation:${JSON.stringify(fkIssues[0])}`);
      }
      this.db.exec('PRAGMA user_version = 3');
    });
  }

  private migrate3to4(): void {
    this.runTransaction(() => {
      const runCols = new Set(
        (this.db.prepare('PRAGMA table_info(runs)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (!runCols.has('role_models_json')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN role_models_json TEXT');
      }
      if (!runCols.has('pending_advisor_question')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN pending_advisor_question TEXT');
      }
      if (!runCols.has('pending_advisor_parent_call_id')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN pending_advisor_parent_call_id TEXT');
      }
      const callCols = new Set(
        (this.db.prepare('PRAGMA table_info(decision_calls)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (!callCols.has('role')) {
        this.db.exec("ALTER TABLE decision_calls ADD COLUMN role TEXT NOT NULL DEFAULT 'jev'");
        this.db.exec("UPDATE decision_calls SET role = 'investigation' WHERE kind = 'investigation'");
      }
      if (!callCols.has('usage_json')) {
        this.db.exec('ALTER TABLE decision_calls ADD COLUMN usage_json TEXT');
      }
      const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
      if (fkIssues.length > 0) {
        throw new Error(`migration_v4_fk_violation:${JSON.stringify(fkIssues[0])}`);
      }
      this.db.exec('PRAGMA user_version = 4');
    });
  }

  private migrate4to5(): void {
    this.runTransaction(() => {
      const attemptCols = new Set(
        (this.db.prepare('PRAGMA table_info(attempts)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (attemptCols.size > 0) {
        if (!attemptCols.has('attempt_kind')) {
          this.db.exec("ALTER TABLE attempts ADD COLUMN attempt_kind TEXT NOT NULL DEFAULT 'legacy_unknown'");
        }
        if (!attemptCols.has('invocation_id')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN invocation_id TEXT');
        }
        if (!attemptCols.has('started_at')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN started_at TEXT');
        }
        if (!attemptCols.has('ended_at')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN ended_at TEXT');
        }
        if (!attemptCols.has('prompt_chars')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN prompt_chars INTEGER');
        }
        if (!attemptCols.has('contract_chars')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN contract_chars INTEGER');
        }
        if (!attemptCols.has('duration_ms')) {
          this.db.exec('ALTER TABLE attempts ADD COLUMN duration_ms INTEGER');
        }
      }

      const verificationCols = new Set(
        (this.db.prepare('PRAGMA table_info(verifications)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (verificationCols.size > 0) {
        if (!verificationCols.has('invocation_id')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN invocation_id TEXT');
        }
        if (!verificationCols.has('command_index')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN command_index INTEGER');
        }
        if (!verificationCols.has('stdout_log_path')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN stdout_log_path TEXT');
        }
        if (!verificationCols.has('stderr_log_path')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN stderr_log_path TEXT');
        }
        if (!verificationCols.has('stdout_file_truncated')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN stdout_file_truncated INTEGER NOT NULL DEFAULT 0');
        }
        if (!verificationCols.has('stderr_file_truncated')) {
          this.db.exec('ALTER TABLE verifications ADD COLUMN stderr_file_truncated INTEGER NOT NULL DEFAULT 0');
        }
      }

      const callCols = new Set(
        (this.db.prepare('PRAGMA table_info(decision_calls)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (callCols.size > 0) {
        if (!callCols.has('invocation_id')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN invocation_id TEXT');
        }
        if (!callCols.has('started_at')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN started_at TEXT');
        }
        if (!callCols.has('ended_at')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN ended_at TEXT');
        }
        if (!callCols.has('prompt_chars')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN prompt_chars INTEGER');
        }
        if (!callCols.has('contract_chars')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN contract_chars INTEGER');
        }
        if (!callCols.has('duration_ms')) {
          this.db.exec('ALTER TABLE decision_calls ADD COLUMN duration_ms INTEGER');
        }
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS run_invocations (
          invocation_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          window_calls_used INTEGER,
          window_max_calls INTEGER,
          end_phase TEXT,
          end_status TEXT,
          halt_reason TEXT,
          observed_error TEXT,
          model_blocked_reason TEXT,
          settled INTEGER,
          FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
        )
      `);

      const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
      if (fkIssues.length > 0) {
        throw new Error(`migration_v5_fk_violation:${JSON.stringify(fkIssues[0])}`);
      }
      this.db.exec('PRAGMA user_version = 5');
    });
  }

  private migrate5to6(): void {
    this.runTransaction(() => {
      const verificationCols = new Set(
        (this.db.prepare('PRAGMA table_info(verifications)').all() as SqlRow[]).map((c) => String(c.name)),
      );
      if (verificationCols.size > 0 && !verificationCols.has('log_persist_error')) {
        this.db.exec('ALTER TABLE verifications ADD COLUMN log_persist_error TEXT');
      }
      const fkIssues = this.db.prepare('PRAGMA foreign_key_check').all() as SqlRow[];
      if (fkIssues.length > 0) {
        throw new Error(`migration_v6_fk_violation:${JSON.stringify(fkIssues[0])}`);
      }
      this.db.exec('PRAGMA user_version = 6');
    });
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
    const executionPhase: ExecutionPhase = input.executionPhase
      ?? (input.contract ? 'slice_execution' : 'preparation');
    const activeContract = executionPhase === 'preparation' ? null : (input.contract ?? null);
    const firstSliceId = activeContract?.slices[0]?.sliceId ?? null;

    this.runTransaction(() => {
      this.db.prepare(`
        INSERT INTO runs (
          run_id, repo_root, contract_dir, contract_json, draft_contract_json,
          request_text, request_source, target_branch,
          worktree_path, run_branch, start_baseline_sha, verified_checkpoint_sha,
          final_commit_sha, landed, land_reason, execution_phase, in_flight_attempt_id,
          needs_jev_on_resume, last_jev_report_json, total_model_calls,
          agent, model, effort, role_models_json, active_slice_id, active_thread_id, status,
          halt_reason, pending_prompt, conditional_notes_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, NULL, 0, NULL, 0, ?, ?, ?, ?, ?, NULL, 'running', NULL, ?, '[]', ?, ?)
      `).run(
        input.runId,
        input.repoRoot,
        input.contractDir,
        activeContract ? JSON.stringify(activeContract) : null,
        input.draftContract ? JSON.stringify(input.draftContract) : null,
        input.requestText ?? null,
        input.requestSource ?? null,
        input.targetBranch,
        input.worktreePath,
        input.runBranch,
        input.startBaselineSha,
        executionPhase,
        input.agent ?? 'codex',
        input.model ?? null,
        input.effort ?? null,
        input.roleModels ? JSON.stringify(input.roleModels) : null,
        firstSliceId,
        input.initialPrompt ?? null,
        timestamp,
        timestamp,
      );

      if (activeContract) {
        const insertSlice = this.db.prepare(`
          INSERT INTO slices (
            run_id, slice_id, sequence, title, independent_boundary,
            status, model_calls, verified_commit_sha, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)
        `);

        for (const slice of activeContract.slices) {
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

  startInvocation(input: {
    invocationId: string;
    runId: string;
    kind: InvocationKind;
    windowMaxCalls: number;
  }): void {
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO run_invocations (
        invocation_id, run_id, kind, started_at, window_max_calls
      ) VALUES (?, ?, ?, ?, ?)
    `).run(input.invocationId, input.runId, input.kind, ts, input.windowMaxCalls);
  }

  finishInvocation(input: {
    invocationId: string;
    windowCallsUsed: number;
    windowMaxCalls: number;
    endPhase: ExecutionPhase;
    endStatus: RunStatus;
    haltReason: string | null;
    observedError: string | null;
    modelBlockedReason: string | null;
    settled: boolean;
  }): void {
    const ts = nowIso();
    const row = this.db.prepare(
      'SELECT started_at FROM run_invocations WHERE invocation_id = ?',
    ).get(input.invocationId) as SqlRow | undefined;
    const startedMs = row && typeof row.started_at === 'string' ? Date.parse(row.started_at) : NaN;
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.parse(ts) - startedMs) : null;
    this.db.prepare(`
      UPDATE run_invocations
      SET ended_at = ?, duration_ms = ?, window_calls_used = ?, window_max_calls = ?,
          end_phase = ?, end_status = ?, halt_reason = ?, observed_error = ?,
          model_blocked_reason = ?, settled = ?
      WHERE invocation_id = ?
    `).run(
      ts,
      durationMs,
      input.windowCallsUsed,
      input.windowMaxCalls,
      input.endPhase,
      input.endStatus,
      input.haltReason,
      input.observedError,
      input.modelBlockedReason,
      input.settled ? 1 : 0,
      input.invocationId,
    );
  }

  listInvocations(runId: string): RunInvocationRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM run_invocations WHERE run_id = ? ORDER BY rowid ASC',
    ).all(runId) as SqlRow[];
    return rows.map((row) => ({
      invocationId: String(row.invocation_id),
      runId: String(row.run_id),
      kind: String(row.kind) as InvocationKind,
      startedAt: String(row.started_at),
      endedAt: strOrNull(row.ended_at),
      durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
      windowCallsUsed: row.window_calls_used === null || row.window_calls_used === undefined ? null : Number(row.window_calls_used),
      windowMaxCalls: row.window_max_calls === null || row.window_max_calls === undefined ? null : Number(row.window_max_calls),
      endPhase: strOrNull(row.end_phase) as ExecutionPhase | null,
      endStatus: strOrNull(row.end_status) as RunStatus | null,
      haltReason: strOrNull(row.halt_reason),
      observedError: strOrNull(row.observed_error),
      modelBlockedReason: strOrNull(row.model_blocked_reason),
      settled: row.settled === null || row.settled === undefined ? null : Number(row.settled) === 1,
    }));
  }

  prepareWorkerAttempt(input: PrepareWorkerAttemptInput): void {
    const timestamp = nowIso();
    this.runTransaction(() => {
      this.db.prepare(
        'INSERT INTO attempts (attempt_id,run_id,slice_id,attempt_number,attempt_kind,invocation_id,' +
        'started_at,ended_at,prompt_chars,contract_chars,duration_ms,thread_id,turn_id,' +
        'parent_commit_sha,attempt_commit_sha,turn_status,turn_settled,changed_paths_json,mutated_paths_json,' +
        "usage_json,execution_error_json,signal_status,worker_signal_json,raw_message,restore_action,restored_to_sha,created_at) " +
        "VALUES (?,?,?,?,'worker_turn',?,?,NULL,?,?,NULL,?,NULL,NULL,NULL,'unknown',0,'[]','[]',NULL,NULL,'missing',NULL,NULL,'none',NULL,?)",
      ).run(
        input.attemptId,
        input.runId,
        input.sliceId,
        input.attemptNumber,
        input.invocationId ?? null,
        timestamp,
        input.promptChars ?? null,
        input.contractChars ?? null,
        input.threadId,
        timestamp,
      );
      this.db.prepare(
        'UPDATE runs SET in_flight_attempt_id = ?, updated_at = ? WHERE run_id = ?',
      ).run(input.attemptId, timestamp, input.runId);
    });
  }

  finishWorkerAttempt(input: FinishWorkerAttemptInput): void {
    const timestamp = nowIso();
    const shouldClear = input.clearInFlight !== false;
    this.runTransaction(() => {
      this.db.prepare(`
        UPDATE attempts
        SET thread_id = ?, turn_id = ?, parent_commit_sha = ?, attempt_commit_sha = ?,
            turn_status = ?, turn_settled = ?, changed_paths_json = ?,
            usage_json = ?, execution_error_json = ?, signal_status = ?,
            worker_signal_json = ?, raw_message = ?,
            ended_at = ?, duration_ms = ?,
            prompt_chars = COALESCE(?, prompt_chars),
            contract_chars = COALESCE(?, contract_chars)
        WHERE attempt_id = ?
      `).run(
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
        input.durationMs ?? null,
        input.promptChars ?? null,
        input.contractChars ?? null,
        input.attemptId,
      );
      if (shouldClear) {
        this.db.prepare('UPDATE runs SET in_flight_attempt_id = NULL, updated_at = ? WHERE run_id = ?').run(timestamp, input.runId);
      }
    });
  }

  recordAttempt(input: RecordAttemptInput): void {
    const timestamp = nowIso();
    const shouldClear = input.clearInFlight !== false;
    const attemptKind: AttemptKind = input.attemptKind ?? 'worker_turn';
    this.runTransaction(() => {
      this.db.prepare(
        'INSERT INTO attempts (attempt_id,run_id,slice_id,attempt_number,attempt_kind,invocation_id,' +
        'started_at,ended_at,prompt_chars,contract_chars,duration_ms,thread_id,turn_id,' +
        'parent_commit_sha,attempt_commit_sha,turn_status,turn_settled,changed_paths_json,mutated_paths_json,' +
        "usage_json,execution_error_json,signal_status,worker_signal_json,raw_message,restore_action,restored_to_sha,created_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'[]',?,?,?,?,?,'none',NULL,?)",
      ).run(
        input.attemptId, input.runId, input.sliceId, input.attemptNumber,
        attemptKind, input.invocationId ?? null,
        input.startedAt ?? timestamp, input.endedAt ?? timestamp,
        input.promptChars ?? null, input.contractChars ?? null, input.durationMs ?? null,
        input.threadId, input.turnId, input.parentCommitSha, input.attemptCommitSha,
        input.turnStatus, input.turnSettled ? 1 : 0, JSON.stringify(input.changedPaths),
        input.usage ? JSON.stringify(input.usage) : null,
        input.executionError ? JSON.stringify(input.executionError) : null,
        input.signalStatus, input.workerSignal ? JSON.stringify(input.workerSignal) : null,
        input.rawMessage, timestamp,
      );
      if (shouldClear) {
        this.db.prepare('UPDATE runs SET in_flight_attempt_id = NULL, updated_at = ? WHERE run_id = ?').run(timestamp, input.runId);
      }
    });
  }

  updateAttemptMutatedPaths(attemptId: string, mutatedPaths: readonly string[]): void {
    this.db.prepare('UPDATE attempts SET mutated_paths_json = ? WHERE attempt_id = ?').run(JSON.stringify([...mutatedPaths]), attemptId);
  }

  prepareJevCall(input: PrepareJevCallInput): void {
    const ts = nowIso();
    const role: DecisionCallRole = input.role ?? 'jev';
    this.db.prepare(
      'INSERT INTO decision_calls (call_id,run_id,kind,role,invocation_id,source_attempt_id,parent_call_id,' +
      "trigger,model,effort,started_at,prompt_chars,contract_chars,created_at) VALUES (?,?,'jev',?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      input.callId, input.runId, role, input.invocationId ?? null,
      input.sourceAttemptId, input.parentCallId,
      input.trigger, input.model, input.effort,
      ts, input.promptChars ?? null, input.contractChars ?? null, ts,
    );
  }

  prepareInvestigationCall(input: PrepareJevCallInput): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.db.prepare(
        'INSERT INTO decision_calls (call_id,run_id,kind,role,invocation_id,source_attempt_id,parent_call_id,' +
        "trigger,model,effort,started_at,prompt_chars,contract_chars,created_at) VALUES (?,?,'investigation','investigation',?,?,?,?,?,?,?,?,?,?)"
      ).run(
        input.callId, input.runId, input.invocationId ?? null,
        input.sourceAttemptId, input.parentCallId,
        input.trigger, input.model, input.effort,
        ts, input.promptChars ?? null, input.contractChars ?? null, ts,
      );
      this.db.prepare(
        'UPDATE runs SET in_flight_attempt_id = ?, needs_jev_on_resume = 1, updated_at = ? WHERE run_id = ?'
      ).run(`${input.callId}:investigation`, ts, input.runId);
    });
  }

  updateDecisionCallPromptMeta(callId: string, promptChars: number | null, contractChars: number | null): void {
    this.db.prepare(
      'UPDATE decision_calls SET prompt_chars = COALESCE(?, prompt_chars), contract_chars = COALESCE(?, contract_chars) WHERE call_id = ?'
    ).run(promptChars, contractChars, callId);
  }

  finishInvestigationCall(input: {
    callId: string;
    runId?: string;
    reportText: string | null;
    errorMessage?: string | null;
    usage?: WorkerUsage | null;
    durationMs?: number | null;
    clearInFlight?: boolean;
  }): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.db.prepare(
        'UPDATE decision_calls SET report_text = ?, error_message = ?, usage_json = ?, ended_at = ?, duration_ms = COALESCE(?, duration_ms) WHERE call_id = ?'
      ).run(
        input.reportText,
        input.errorMessage ?? null,
        input.usage ? JSON.stringify(input.usage) : null,
        ts,
        input.durationMs ?? null,
        input.callId,
      );
      if (input.clearInFlight === true && input.runId) {
        this.db.prepare(
          'UPDATE runs SET in_flight_attempt_id = NULL, updated_at = ? WHERE run_id = ?'
        ).run(ts, input.runId);
      }
    });
  }

  private mapDecisionCallRow(row: SqlRow): DecisionCallRecord {
    const kind = String(row.kind);
    const defaultRole: DecisionCallRole = kind === 'investigation' ? 'investigation' : 'jev';
    return {
      callId: String(row.call_id),
      runId: String(row.run_id),
      kind,
      role: (strOrNull(row.role) ?? defaultRole) as DecisionCallRole,
      invocationId: strOrNull(row.invocation_id),
      sourceAttemptId: strOrNull(row.source_attempt_id),
      parentCallId: strOrNull(row.parent_call_id),
      trigger: String(row.trigger),
      model: strOrNull(row.model),
      effort: strOrNull(row.effort),
      decisionJson: parseJson<Record<string, unknown> | null>(row.decision_json, null),
      reportText: strOrNull(row.report_text),
      usage: parseJson<WorkerUsage | null>(row.usage_json, null),
      errorMessage: strOrNull(row.error_message),
      startedAt: strOrNull(row.started_at),
      endedAt: strOrNull(row.ended_at),
      promptChars: row.prompt_chars === null || row.prompt_chars === undefined ? null : Number(row.prompt_chars),
      contractChars: row.contract_chars === null || row.contract_chars === undefined ? null : Number(row.contract_chars),
      durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
      createdAt: String(row.created_at),
    };
  }

  listDecisionCalls(runId: string): DecisionCallRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM decision_calls WHERE run_id = ? ORDER BY rowid ASC'
    ).all(runId) as SqlRow[];
    return rows.map((row) => this.mapDecisionCallRow(row));
  }

  listInvestigationCalls(runId: string): DecisionCallRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM decision_calls WHERE run_id = ? AND kind = 'investigation' ORDER BY rowid ASC"
    ).all(runId) as SqlRow[];
    return rows.map((row) => this.mapDecisionCallRow(row));
  }

  listClarificationQuestions(runId: string): ClarificationQuestionRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM clarification_questions WHERE run_id = ? ORDER BY rowid ASC'
    ).all(runId) as SqlRow[];
    return rows.map((row) => this.mapClarificationRow(row));
  }

  /**
   * Atomically activates a preparation run's finalized contract, registers slices,
   * records the `begin_execution` decision, and transitions to `slice_execution`.
   */
  activatePreparationContract(input: {
    runId: string;
    contract: TaskContract;
    callId: string;
    decision: Record<string, unknown>;
    lastJevReport: Record<string, unknown>;
    initialPrompt: string;
    usage?: WorkerUsage | null;
    durationMs?: number | null;
    clearPendingAdvisor?: boolean;
  }): void {
    const ts = nowIso();
    const firstSliceId = input.contract.slices[0]?.sliceId ?? null;
    if (!firstSliceId) {
      throw new Error('task_contract_slices_required');
    }
    this.runTransaction(() => {
      this.closeJevCallWithDecision({
        callId: input.callId,
        runId: input.runId,
        sourceAttemptId: null,
        decision: input.decision,
        lastJevReport: input.lastJevReport,
        restoreAction: 'none',
        restoredToSha: null,
        usage: input.usage ?? null,
        durationMs: input.durationMs ?? null,
        clearPendingAdvisor: input.clearPendingAdvisor === true,
      }, ts);

      this.db.prepare(`
        UPDATE runs
        SET contract_json = ?, execution_phase = 'slice_execution',
            active_slice_id = ?, pending_prompt = ?, status = 'running',
            halt_reason = NULL, updated_at = ?
        WHERE run_id = ?
      `).run(
        JSON.stringify(input.contract),
        firstSliceId,
        input.initialPrompt,
        ts,
        input.runId,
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
          ts,
        );
      }
    });
  }

  finishJevCallError(callId: string, errorMessage: string, usage?: WorkerUsage | null, durationMs?: number | null): void {
    const ts = nowIso();
    this.db.prepare(
      'UPDATE decision_calls SET error_message = ?, usage_json = COALESCE(?, usage_json), ended_at = ?, duration_ms = COALESCE(?, duration_ms) WHERE call_id = ?'
    ).run(errorMessage, usage ? JSON.stringify(usage) : null, ts, durationMs ?? null, callId);
  }

  recordJevDecision(input: RecordJevDecisionInput): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.closeJevCallWithDecision(input, ts);
    });
  }

  /** Single write path for closing a prepared call with its decision. Callers own the transaction. */
  private closeJevCallWithDecision(input: RecordJevDecisionInput, ts: string): void {
    this.db.prepare(
      'UPDATE decision_calls SET decision_json = ?, usage_json = COALESCE(?, usage_json), ended_at = ?, duration_ms = COALESCE(?, duration_ms) WHERE call_id = ?'
    ).run(
      JSON.stringify(input.decision),
      input.usage ? JSON.stringify(input.usage) : null,
      ts,
      input.durationMs ?? null,
      input.callId,
    );
    if (input.clearPendingAdvisor === true) {
      this.db.prepare(
        'UPDATE runs SET last_jev_report_json = ?, needs_jev_on_resume = 0, pending_advisor_question = NULL, pending_advisor_parent_call_id = NULL, updated_at = ? WHERE run_id = ?'
      ).run(JSON.stringify(input.lastJevReport), ts, input.runId);
    } else {
      this.db.prepare(
        'UPDATE runs SET last_jev_report_json = ?, needs_jev_on_resume = 0, updated_at = ? WHERE run_id = ?'
      ).run(JSON.stringify(input.lastJevReport), ts, input.runId);
    }
    if (input.sourceAttemptId) {
      this.db.prepare(
        'UPDATE attempts SET restore_action = ?, restored_to_sha = ? WHERE attempt_id = ?'
      ).run(input.restoreAction, input.restoredToSha, input.sourceAttemptId);
    }
  }

  /**
   * One transaction for `consult_advisor`: close base Jev's call, record the pending
   * advisor question/parent link, and set `needs_jev_on_resume = 1` so any interruption
   * resumes directly at the advisor call.
   */
  recordConsultAdvisorDecision(input: RecordJevDecisionInput & { question: string }): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.closeJevCallWithDecision({ ...input, clearPendingAdvisor: false }, ts);
      this.db.prepare(
        'UPDATE runs SET pending_advisor_question = ?, pending_advisor_parent_call_id = ?, needs_jev_on_resume = 1, updated_at = ? WHERE run_id = ?'
      ).run(input.question, input.callId, ts, input.runId);
    });
  }

  recordVerifications(records: readonly RecordVerificationInput[]): void {
    if (records.length === 0) return;
    const timestamp = nowIso();
    this.runTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO verifications (
          verification_id, run_id, slice_id, attempt_id, invocation_id, command_index, phase, command,
          exit_code, timed_out, process_settled, duration_ms, stdout_excerpt, stderr_excerpt,
          stdout_log_path, stderr_log_path, stdout_file_truncated, stderr_file_truncated,
          log_persist_error, passed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let idx = 0; idx < records.length; idx += 1) {
        const item = records[idx]!;
        stmt.run(
          item.verificationId,
          item.runId,
          item.sliceId,
          item.attemptId,
          item.invocationId ?? null,
          item.commandIndex ?? idx,
          item.phase,
          item.command,
          item.exitCode,
          item.timedOut ? 1 : 0,
          item.processSettled ? 1 : 0,
          item.durationMs,
          item.stdoutExcerpt,
          item.stderrExcerpt,
          item.stdoutLogPath ?? null,
          item.stderrLogPath ?? null,
          item.stdoutFileTruncated ? 1 : 0,
          item.stderrFileTruncated ? 1 : 0,
          item.logPersistError ?? null,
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
    roleModels?: RoleModelConfig | null;
    pendingAdvisorQuestion?: string | null;
    pendingAdvisorParentCallId?: string | null;
    conditionalNotes?: ConditionalNote[];
  }): void {
    const current = this.getRun(input.runId);
    if (!current) throw new Error(`run_not_found:${input.runId}`);
    const timestamp = nowIso();
    const lastJevReport = input.lastJevReport !== undefined ? input.lastJevReport : current.lastJevReport;
    const roleModels = input.roleModels !== undefined ? input.roleModels : current.roleModels;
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
          role_models_json = ?,
          pending_advisor_question = ?,
          pending_advisor_parent_call_id = ?,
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
      roleModels ? JSON.stringify(roleModels) : null,
      input.pendingAdvisorQuestion !== undefined ? input.pendingAdvisorQuestion : current.pendingAdvisorQuestion,
      input.pendingAdvisorParentCallId !== undefined ? input.pendingAdvisorParentCallId : current.pendingAdvisorParentCallId,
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
        attemptKind: (strOrNull(row.attempt_kind) ?? 'legacy_unknown') as AttemptKind,
        invocationId: strOrNull(row.invocation_id),
        startedAt: strOrNull(row.started_at),
        endedAt: strOrNull(row.ended_at),
        promptChars: row.prompt_chars === null || row.prompt_chars === undefined ? null : Number(row.prompt_chars),
        contractChars: row.contract_chars === null || row.contract_chars === undefined ? null : Number(row.contract_chars),
        durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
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
        invocationId: strOrNull(row.invocation_id),
        commandIndex: row.command_index === null || row.command_index === undefined ? null : Number(row.command_index),
        phase: String(row.phase) as 'slice' | 'final_gate',
        command: String(row.command),
        exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
        timedOut: Number(row.timed_out) === 1,
        processSettled: row.process_settled === undefined ? true : Number(row.process_settled) === 1,
        durationMs: Number(row.duration_ms),
        stdoutExcerpt: String(row.stdout_excerpt ?? ''),
        stderrExcerpt: String(row.stderr_excerpt ?? ''),
        stdoutLogPath: strOrNull(row.stdout_log_path),
        stderrLogPath: strOrNull(row.stderr_log_path),
        stdoutFileTruncated: Number(row.stdout_file_truncated ?? 0) === 1,
        stderrFileTruncated: Number(row.stderr_file_truncated ?? 0) === 1,
        logPersistError: strOrNull(row.log_persist_error),
        passed: Number(row.passed) === 1,
        createdAt: String(row.created_at),
      })),
    };
  }

  getClarificationQuestion(questionId: string): ClarificationQuestionRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM clarification_questions WHERE question_id = ?',
    ).get(questionId) as SqlRow | undefined;
    if (!row) return null;
    return this.mapClarificationRow(row);
  }

  private mapClarificationRow(row: SqlRow): ClarificationQuestionRecord {
    return {
      questionId: String(row.question_id), runId: String(row.run_id),
      sourceAttemptId: strOrNull(row.source_attempt_id), sourceCallId: strOrNull(row.source_call_id),
      questionText: String(row.question_text), answerText: strOrNull(row.answer_text),
      answeredAt: strOrNull(row.answered_at), createdAt: String(row.created_at),
    };
  }

  getLastJevDecisionSourceAttemptId(runId: string): string | null {
    const row = this.db.prepare(
      'SELECT source_attempt_id FROM decision_calls ' +
      'WHERE run_id = ? AND source_attempt_id IS NOT NULL ' +
      'ORDER BY created_at DESC, rowid DESC LIMIT 1'
    ).get(runId) as SqlRow | undefined;
    return row ? strOrNull(row.source_attempt_id) : null;
  }

  /**
   * The answered exchange a resuming Jev call must still see. Read from the ledger on every
   * Jev-bound resume path, so an answer survives later halts (judge unavailable, budget)
   * instead of living only in the directive built when the answer arrived.
   */
  getLatestAnsweredClarification(runId: string): ClarificationQuestionRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM clarification_questions WHERE run_id = ? AND answer_text IS NOT NULL ' +
      'ORDER BY answered_at DESC, rowid DESC LIMIT 1',
    ).get(runId) as SqlRow | undefined;
    if (!row) return null;
    return this.mapClarificationRow(row);
  }

  /**
   * One transaction for the whole `ask_user` outcome: close the judgment call, record the
   * question, and move the run to its waiting state. Split across transactions, an
   * interruption could leave a recorded decision with no question, or a question on a run
   * still marked running.
   */
  recordAskUserDecision(input: RecordJevDecisionInput & {
    questionId: string; questionText: string;
  }): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.closeJevCallWithDecision(input, ts);
      this.db.prepare('INSERT INTO clarification_questions (question_id,run_id,source_attempt_id,source_call_id,question_text,created_at) VALUES (?,?,?,?,?,?)').run(input.questionId, input.runId, input.sourceAttemptId, input.callId, input.questionText, ts);
      this.db.prepare("UPDATE runs SET status = 'paused_clarification', halt_reason = 'clarification_requested', pending_question_id = ?, pending_prompt = NULL, updated_at = ? WHERE run_id = ?").run(input.questionId, ts, input.runId);
    });
  }

  recordClarificationAnswer(input: { runId: string; questionId: string; answerText: string }): void {
    const ts = nowIso();
    this.runTransaction(() => {
      this.db.prepare('UPDATE clarification_questions SET answer_text = ?, answered_at = ? WHERE question_id = ?').run(input.answerText, ts, input.questionId);
      this.db.prepare("UPDATE runs SET status = 'running', halt_reason = NULL, needs_jev_on_resume = 1, pending_question_id = NULL, updated_at = ? WHERE run_id = ?").run(ts, input.runId);
    });
  }

  close(): void {
    this.db.close();
  }

  private mapRunRow(row: SqlRow): RunRecord {
    let contract: TaskContract | null = null;
    if (row.contract_json !== null && row.contract_json !== undefined) {
      contract = JSON.parse(String(row.contract_json)) as TaskContract;
    }
    let draftContract: TaskContract | null = null;
    if (row.draft_contract_json !== null && row.draft_contract_json !== undefined) {
      draftContract = JSON.parse(String(row.draft_contract_json)) as TaskContract;
    }
    return {
      runId: String(row.run_id),
      repoRoot: String(row.repo_root),
      contractDir: strOrNull(row.contract_dir),
      contract,
      draftContract,
      requestText: strOrNull(row.request_text),
      requestSource: strOrNull(row.request_source),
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
      roleModels: parseJson<RoleModelConfig | null>(row.role_models_json, null),
      activeSliceId: strOrNull(row.active_slice_id),
      activeThreadId: strOrNull(row.active_thread_id),
      status: String(row.status) as RunStatus,
      haltReason: strOrNull(row.halt_reason),
      pendingPrompt: strOrNull(row.pending_prompt),
      pendingQuestionId: strOrNull(row.pending_question_id),
      pendingAdvisorQuestion: strOrNull(row.pending_advisor_question),
      pendingAdvisorParentCallId: strOrNull(row.pending_advisor_parent_call_id),
      conditionalNotes: parseJson<ConditionalNote[]>(row.conditional_notes_json, []),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
