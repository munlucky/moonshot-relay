import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import { ModelGateway } from '../src/core/model-gateway.js';
import { RunStore } from '../src/storage/run-store.js';
import {
  createRunWorktree,
  landCommitToTargetBranch,
  parsePorcelainZPaths,
} from '../src/workspace/run-worktree.js';

const git = (cwd: string, args: string[]): string => {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
};

const safeRm = async (dir: string): Promise<void> => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'EBUSY' && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        continue;
      }
      if (code !== 'EBUSY') throw error;
    }
  }
};

const createRepo = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Relay Test']);
  git(dir, ['config', 'user.email', 'relay@example.invalid']);
  await writeFile(path.join(dir, 'value.txt'), 'base');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
};

test('Worktree: lossless -z paths, settled commit guard, checkpoint restore, squash tree identity, and multi-worktree landing safety', async (t) => {
  assert.deepEqual(
    parsePorcelainZPaths(' M value.txt\0?? dir/my file.txt\0R  new.txt\0old.txt\0'),
    ['dir/my file.txt', 'new.txt', 'value.txt'],
  );
  // A backslash can be part of a real POSIX path and must not be rewritten.
  assert.deepEqual(
    parsePorcelainZPaths('?? weird\\name.txt\0 M src/a.ts\0'),
    ['src/a.ts', 'weird\\name.txt'],
  );

  const mainRepo = await createRepo('relay-v2-wt-main-');
  const devDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-wt-dev-'));
  const devRepo = path.join(devDir, 'dev');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-wt-state-'));
  git(mainRepo, ['worktree', 'add', '-b', 'dev', devRepo]);

  t.after(async () => {
    await safeRm(stateDir);
    await safeRm(devDir);
    await safeRm(mainRepo);
  });

  const wt = await createRunWorktree({
    repoRoot: mainRepo,
    runId: 'wt-run-1',
    worktreesRoot: path.join(stateDir, 'wt'),
  });

  await writeFile(path.join(wt.worktreePath, 'value.txt'), 'changed');
  await mkdir(path.join(wt.worktreePath, 'dir'), { recursive: true });
  await writeFile(path.join(wt.worktreePath, 'dir', 'my file.txt'), 'spaces');
  assert.deepEqual(wt.getStatusChangedPaths(), ['dir/my file.txt', 'value.txt']);

  // Unsettled commit MUST throw
  assert.throws(
    () => wt.commitSettledAttempt({ settled: false, sliceId: 's1', attemptNumber: 1 }),
    /unsettled_git_mutation_forbidden/,
  );

  const a1 = wt.commitSettledAttempt({ settled: true, sliceId: 's1', attemptNumber: 1 });
  assert.equal(a1.hasTreeChanges, true);
  wt.markVerifiedCheckpoint(a1.attemptCommitSha);

  // Failed attempt 2 with untracked file -> preserved in git ref even after restoreToCheckpoint
  await writeFile(path.join(wt.worktreePath, 'scratch.tmp'), 'failed-artifact');
  const a2 = wt.commitSettledAttempt({ settled: true, sliceId: 's2', attemptNumber: 2 });
  const restored = wt.restoreToCheckpoint();
  assert.equal(restored.restoredToSha, a1.attemptCommitSha);
  assert.equal(existsSync(path.join(wt.worktreePath, 'scratch.tmp')), false);
  assert.equal(git(wt.worktreePath, ['show', `${a2.attemptCommitSha}:scratch.tmp`]), 'failed-artifact');

  // Squash verifies HEAD^{tree} identity and refuses landing when target branch is checked out in another worktree
  const squash = wt.squashCommitsForLanding({ commitMessage: 'feat: squash' });
  assert.equal(squash.landed, false);
  const crossLand = landCommitToTargetBranch({
    repoRoot: devRepo,
    startBaselineSha: wt.startBaselineSha,
    finalCommitSha: squash.finalCommitSha,
    targetBranch: 'main',
  });
  assert.equal(crossLand.landed, false);
  assert.equal(crossLand.reason, 'target_checked_out_in_other_worktree');

  // Landing into mainRepo itself succeeds
  const directLand = landCommitToTargetBranch({
    repoRoot: mainRepo,
    startBaselineSha: wt.startBaselineSha,
    finalCommitSha: squash.finalCommitSha,
    targetBranch: 'main',
  });
  assert.equal(directLand.landed, true);
  assert.equal(await readFile(path.join(mainRepo, 'value.txt'), 'utf8'), 'changed');
});

test('RunStore: persists in_flight_attempt_id, model calls, executionPhase, and Jev report in SQLite WAL', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-store-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'store-test',
    objective: 'Check persistence',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });

  store.createRun({
    runId: 'run-store-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: 'main',
    worktreePath: dir,
    runBranch: 'relay/run/run-store-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
    model: 'my-model',
    effort: 'high',
  });

  store.setInFlightAttempt('run-store-1', 'attempt-in-flight');
  store.incrementModelCall('run-store-1', 's1');
  store.updateRunState({
    runId: 'run-store-1',
    lastJevReport: { mode: 'read_only_unsettled_inspection', recommendation: 'keep' },
  });

  const snap = store.getRunSnapshot('run-store-1');
  assert.ok(snap);
  assert.equal(snap.run.inFlightAttemptId, 'attempt-in-flight');
  assert.equal(snap.run.totalModelCalls, 1);
  assert.equal(snap.slices[0]?.modelCalls, 1);
  assert.equal(snap.run.model, 'my-model');
  assert.equal(snap.run.effort, 'high');
  assert.deepEqual(snap.run.lastJevReport, { mode: 'read_only_unsettled_inspection', recommendation: 'keep' });
  assert.equal(snap.run.pendingQuestionId, null);
});

// --- Migration tests ---

const OLD_SCHEMA_NO_AGENT = `
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, contract_dir TEXT,
    contract_json TEXT NOT NULL, target_branch TEXT,
    worktree_path TEXT NOT NULL, run_branch TEXT NOT NULL,
    start_baseline_sha TEXT NOT NULL, verified_checkpoint_sha TEXT,
    final_commit_sha TEXT, landed INTEGER NOT NULL DEFAULT 0, land_reason TEXT,
    execution_phase TEXT NOT NULL DEFAULT 'slice_execution',
    in_flight_attempt_id TEXT, needs_jev_on_resume INTEGER NOT NULL DEFAULT 0,
    last_jev_report_json TEXT, total_model_calls INTEGER NOT NULL DEFAULT 0,
    model TEXT, effort TEXT, active_slice_id TEXT, active_thread_id TEXT,
    status TEXT NOT NULL, halt_reason TEXT, pending_prompt TEXT,
    conditional_notes_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE slices (
    run_id TEXT NOT NULL, slice_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    title TEXT NOT NULL, independent_boundary INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
    verified_commit_sha TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, slice_id),
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
  );
  CREATE TABLE attempts (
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
  CREATE TABLE verifications (
    verification_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
    slice_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    phase TEXT NOT NULL, command TEXT NOT NULL, exit_code INTEGER,
    timed_out INTEGER NOT NULL DEFAULT 0,
    process_settled INTEGER NOT NULL DEFAULT 1,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    stdout_excerpt TEXT NOT NULL DEFAULT '',
    stderr_excerpt TEXT NOT NULL DEFAULT '',
    passed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE,
    FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id) ON DELETE CASCADE
  );
`;

const insertOldRun = (db: DatabaseSync, runId: string, status = 'running', pendingPrompt: string | null = null): void => {
  db.prepare(`
    INSERT INTO runs (run_id, repo_root, contract_json, worktree_path, run_branch,
      start_baseline_sha, status, execution_phase, created_at, updated_at)
    VALUES (?, '/repo', '{"taskId":"t1","objective":"o","acceptanceCriteria":[],"constraints":[],"nonGoals":[],"slices":[],"finalGateCommands":[],"finalGateSkipVerification":true}',
      '/wt', 'relay/run/r1', 'abc', ?, 'slice_execution', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')
  `).run(runId, status);
  if (pendingPrompt !== null) {
    db.prepare(`UPDATE runs SET pending_prompt = ? WHERE run_id = ?`).run(pendingPrompt, runId);
  }
};

const insertSlice = (db: DatabaseSync, runId: string): void => {
  db.prepare(`
    INSERT INTO slices (run_id, slice_id, sequence, title, status, updated_at)
    VALUES (?, 's1', 1, 'Slice 1', 'active', '2024-01-01T00:00:00.000Z')
  `).run(runId);
};

const insertAttempt = (db: DatabaseSync, runId: string, attemptId: string): void => {
  db.prepare(`
    INSERT INTO attempts (attempt_id, run_id, slice_id, attempt_number,
      turn_status, turn_settled, signal_status, restore_action, created_at)
    VALUES (?, ?, 's1', 1, 'completed', 1, 'ok', 'none', '2024-01-01T00:00:00.000Z')
  `).run(attemptId, runId);
};

const insertVerification = (db: DatabaseSync, runId: string, attemptId: string): void => {
  db.prepare(`
    INSERT INTO verifications (verification_id, run_id, slice_id, attempt_id,
      phase, command, passed, created_at)
    VALUES ('v1', ?, 's1', ?, 'slice', 'npm test', 1, '2024-01-01T00:00:00.000Z')
  `).run(runId, attemptId);
};

test('RunStore migration: migrates v0 (no agent col) to v1, preserves all rows', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-no-agent-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  insertOldRun(db, 'r1');
  insertSlice(db, 'r1');
  insertAttempt(db, 'r1', 'a1');
  insertVerification(db, 'r1', 'a1');
  db.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const snap = store.getRunSnapshot('r1');
  assert.ok(snap, 'run should be preserved after migration');
  assert.equal(snap.slices.length, 1);
  assert.equal(snap.attempts.length, 1);
  assert.equal(snap.verifications.length, 1);
  assert.equal(snap.run.agent, 'codex');
  assert.equal(snap.run.pendingQuestionId, null);
  assert.ok(snap.run.contract, 'contract should be parsed after migration');
  assert.equal(snap.run.contract.taskId, 't1');
});

test('RunStore migration: migrates v0 (with agent col) to v1, preserves agent value', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-agent-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  db.exec("ALTER TABLE runs ADD COLUMN agent TEXT NOT NULL DEFAULT 'codex'");
  db.prepare(`
    INSERT INTO runs (run_id, repo_root, contract_json, worktree_path, run_branch,
      start_baseline_sha, agent, status, execution_phase, created_at, updated_at)
    VALUES ('r2', '/repo', '{"taskId":"t2","objective":"o","acceptanceCriteria":[],"constraints":[],"nonGoals":[],"slices":[],"finalGateCommands":[],"finalGateSkipVerification":true}',
      '/wt', 'relay/run/r2', 'abc', 'claude', 'running', 'slice_execution',
      '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')
  `).run();
  db.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const run = store.getRun('r2');
  assert.ok(run);
  assert.equal(run.agent, 'claude');
});

test('RunStore migration: paused_clarification pendingPrompt migrates to clarification_questions', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-clarif-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  insertOldRun(db, 'r3', 'paused_clarification', 'What is the target branch?');
  insertSlice(db, 'r3');
  insertAttempt(db, 'r3', 'a3');
  db.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const run = store.getRun('r3');
  assert.ok(run);
  assert.equal(run.pendingQuestionId, 'migrated-q-r3');
  assert.equal(run.pendingPrompt, null, 'pendingPrompt should be cleared after migration');
});

test('RunStore migration: rolls back on FK violation, preserves data and version=0', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-rollback-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  // Create DB with a FK violation: slice references non-existent run
  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(`
    INSERT INTO slices (run_id, slice_id, sequence, title, status, updated_at)
    VALUES ('ghost-run', 's1', 1, 'Ghost', 'pending', '2024-01-01T00:00:00.000Z')
  `).run();
  db.exec('PRAGMA foreign_keys = ON');
  db.close();

  assert.throws(
    () => new RunStore(dbPath),
    /migration_v1_fk_violation/,
    'RunStore constructor should throw on FK violation',
  );

  // Verify user_version is still 0 (rollback worked)
  const checkDb = new DatabaseSync(dbPath);
  const row = checkDb.prepare('PRAGMA user_version').get() as Record<string, unknown>;
  checkDb.close();
  assert.equal(Number(row.user_version), 0, 'user_version must remain 0 after failed migration');
});

test('RunStore migration: idempotent — runs only once on restart', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-idem-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const store1 = new RunStore(dbPath);
  store1.close();

  // Second open: migration must NOT run again (user_version = 1)
  const store2 = new RunStore(dbPath);
  t.after(() => store2.close());

  const checkDb = new DatabaseSync(dbPath);
  const row = checkDb.prepare('PRAGMA user_version').get() as Record<string, unknown>;
  checkDb.close();
  assert.equal(Number(row.user_version), 4, 'user_version must be 4 after first open');
});

test('RunStore: mapRunRow distinguishes null contract from parse error', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-contract-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  // Directly insert a run with null contract_json
  const db = new DatabaseSync(dbPath);
  db.prepare(`
    INSERT INTO runs (run_id, repo_root, contract_json, worktree_path, run_branch,
      start_baseline_sha, status, execution_phase, created_at, updated_at)
    VALUES ('null-contract', '/repo', NULL, '/wt', 'relay/run/r', 'abc',
      'running', 'slice_execution', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')
  `).run();
  db.close();

  const run = store.getRun('null-contract');
  assert.ok(run);
  assert.equal(run.contract, null, 'null contract_json should map to null contract');
});

test('RunStore migration: migrates v1 (with jev_decision_json) to v2, removes column and creates decision_calls', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-v2-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  // Create a v1 database manually (OLD_SCHEMA_NO_AGENT already has conditional_notes_json)
  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  // Add v1 columns that migrate0to1 would have added
  db.exec("ALTER TABLE runs ADD COLUMN agent TEXT NOT NULL DEFAULT 'codex'");
  db.exec("ALTER TABLE runs ADD COLUMN pending_question_id TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS clarification_questions (
      question_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
      source_attempt_id TEXT, source_call_id TEXT,
      question_text TEXT NOT NULL, answer_text TEXT, answered_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    )
  `);
  // Set user_version = 1 to skip migrate0to1
  db.exec('PRAGMA user_version = 1');
  insertOldRun(db, 'r-v2');
  insertSlice(db, 'r-v2');
  insertAttempt(db, 'r-v2', 'a-v2');
  insertVerification(db, 'r-v2', 'a-v2');
  db.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const snap = store.getRunSnapshot('r-v2');
  assert.ok(snap, 'run should be preserved after v2 migration');
  assert.equal(snap.attempts.length, 1);
  assert.equal(snap.verifications.length, 1);

  // decision_calls table should exist
  const checkDb = new DatabaseSync(dbPath);
  const tableRow = checkDb.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='decision_calls'"
  ).get();
  checkDb.close();
  assert.ok(tableRow, 'decision_calls table must exist after v2 migration');
});

test('RunStore migration: carries existing jev_decision_json into decision_calls with its source attempt', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-carry-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(() => safeRm(dir));

  const db = new DatabaseSync(dbPath);
  db.exec(OLD_SCHEMA_NO_AGENT);
  db.exec("ALTER TABLE runs ADD COLUMN agent TEXT NOT NULL DEFAULT 'codex'");
  db.exec('ALTER TABLE runs ADD COLUMN pending_question_id TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS clarification_questions (
      question_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
      source_attempt_id TEXT, source_call_id TEXT,
      question_text TEXT NOT NULL, answer_text TEXT, answered_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    )
  `);
  db.exec('PRAGMA user_version = 1');
  insertOldRun(db, 'r-carry');
  insertSlice(db, 'r-carry');
  // Two attempts: only the earlier one carries a recorded Jev decision, so the resume point
  // must resolve to it rather than to the newest attempt.
  insertAttempt(db, 'r-carry', 'a-judged');
  db.prepare(`
    INSERT INTO attempts (attempt_id, run_id, slice_id, attempt_number,
      turn_status, turn_settled, signal_status, restore_action, created_at)
    VALUES ('a-newer', 'r-carry', 's1', 2, 'completed', 1, 'ok', 'none', '2024-01-02T00:00:00.000Z')
  `).run();
  db.prepare('UPDATE attempts SET jev_decision_json = ? WHERE attempt_id = ?').run(
    JSON.stringify({ action: 'continue_session', directive: 'keep going', note: null }),
    'a-judged',
  );
  db.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const snap = store.getRunSnapshot('r-carry');
  assert.ok(snap);
  assert.equal(snap.attempts.length, 2, 'both attempts survive the rebuild');

  const checkDb = new DatabaseSync(dbPath);
  const rows = checkDb.prepare('SELECT * FROM decision_calls WHERE run_id = ?').all('r-carry') as Array<Record<string, unknown>>;
  checkDb.close();

  assert.equal(rows.length, 1, 'the existing decision must be carried, not dropped');
  const carried = rows[0]!;
  assert.equal(carried.source_attempt_id, 'a-judged', 'source link to the judged attempt is preserved');
  assert.equal(carried.parent_call_id, null, 'past call chains are not invented');
  assert.equal(carried.created_at, '2024-01-01T00:00:00.000Z', 'original timestamp is preserved');
  assert.deepEqual(
    JSON.parse(String(carried.decision_json)),
    { action: 'continue_session', directive: 'keep going', note: null },
    'decision payload is carried verbatim',
  );
  assert.equal(
    store.getLastJevDecisionSourceAttemptId('r-carry'),
    'a-judged',
    'resume point selection still finds the judged attempt after migration',
  );
});

test('RunStore: prepareJevCall + recordJevDecision stores decision_calls, updates last_jev_report, and respects sourceAttemptId for resume point selection', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-decision-calls-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'dc-test',
    objective: 'Test decision calls',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });

  store.createRun({
    runId: 'run-dc-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: null,
    worktreePath: dir,
    runBranch: 'relay/run/run-dc-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
  });

  store.recordAttempt({
    attemptId: 'a1',
    runId: 'run-dc-1',
    sliceId: 's1',
    attemptNumber: 1,
    threadId: null,
    turnId: null,
    parentCommitSha: null,
    attemptCommitSha: 'sha1',
    turnStatus: 'completed',
    turnSettled: true,
    changedPaths: [],
    usage: null,
    executionError: null,
    signalStatus: 'valid',
    workerSignal: { status: 'ready', summary: 'done' },
    rawMessage: null,
  });

  store.recordAttempt({
    attemptId: 'a2',
    runId: 'run-dc-1',
    sliceId: 's1',
    attemptNumber: 2,
    threadId: null,
    turnId: null,
    parentCommitSha: null,
    attemptCommitSha: 'sha2',
    turnStatus: 'completed',
    turnSettled: true,
    changedPaths: [],
    usage: null,
    executionError: null,
    signalStatus: 'valid',
    workerSignal: { status: 'ready', summary: 'done2' },
    rawMessage: null,
  });

  // Prepare then finish two Jev decisions: first for a1, second for a1 again (chained)
  store.prepareJevCall({
    callId: 'call-1',
    runId: 'run-dc-1',
    sourceAttemptId: 'a1',
    parentCallId: null,
    trigger: 'slice_verification_failed',
    model: null,
    effort: null,
  });
  store.recordJevDecision({
    callId: 'call-1',
    runId: 'run-dc-1',
    sourceAttemptId: 'a1',
    decision: { action: 'ask_user', question: 'What to do?' },
    lastJevReport: { trigger: 'slice_verification_failed', decision: { action: 'ask_user' } },
    restoreAction: 'none',
    restoredToSha: null,
  });

  // Second decision also for a1 (not a2), simulating a chained call
  store.prepareJevCall({
    callId: 'call-2',
    runId: 'run-dc-1',
    sourceAttemptId: 'a1',
    parentCallId: 'call-1',
    trigger: 'answer_received',
    model: null,
    effort: null,
  });
  store.recordJevDecision({
    callId: 'call-2',
    runId: 'run-dc-1',
    sourceAttemptId: 'a1',
    decision: { action: 'pause_blocked', reason: 'needs manual review' },
    lastJevReport: { trigger: 'answer_received', decision: { action: 'pause_blocked' } },
    restoreAction: 'none',
    restoredToSha: null,
  });

  // Both calls recorded, not overwriting each other
  const run = store.getRun('run-dc-1');
  assert.ok(run);
  assert.deepEqual(run.lastJevReport, { trigger: 'answer_received', decision: { action: 'pause_blocked' } });

  // getLastJevDecisionSourceAttemptId returns a1, not a2 (most recent attempt)
  const sourceAttemptId = store.getLastJevDecisionSourceAttemptId('run-dc-1');
  assert.equal(sourceAttemptId, 'a1', 'resume point must be actual source attempt, not most recent attempt');

  // restore_action on a1 must be updated from last call
  const snap = store.getRunSnapshot('run-dc-1');
  assert.ok(snap);
  const a1 = snap.attempts.find((a) => a.attemptId === 'a1');
  assert.ok(a1);
  assert.equal(a1.signals.restoreAction, 'none');
});

test('RunStore: prepareJevCall + finishJevCallError records trigger, sourceAttemptId, and error without decision', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-jev-error-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'err-test',
    objective: 'Error recording',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });
  store.createRun({
    runId: 'run-err-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: null,
    worktreePath: dir,
    runBranch: 'relay/run/run-err-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
  });
  store.recordAttempt({
    attemptId: 'a1',
    runId: 'run-err-1',
    sliceId: 's1',
    attemptNumber: 1,
    threadId: null,
    turnId: null,
    parentCommitSha: null,
    attemptCommitSha: 'sha1',
    turnStatus: 'completed',
    turnSettled: true,
    changedPaths: [],
    usage: null,
    executionError: null,
    signalStatus: 'valid',
    workerSignal: { status: 'ready', summary: 'done' },
    rawMessage: null,
  });

  store.prepareJevCall({
    callId: 'call-err-1',
    runId: 'run-err-1',
    sourceAttemptId: 'a1',
    parentCallId: null,
    trigger: 'slice_verification_failed',
    model: 'test-model',
    effort: 'low',
  });
  store.finishJevCallError('call-err-1', 'HTTP 401 Unauthorized');

  const db = new DatabaseSync(store.dbPath);
  const row = db.prepare('SELECT * FROM decision_calls WHERE call_id = ?').get('call-err-1') as Record<string, unknown>;
  db.close();

  assert.ok(row, 'row must exist after prepare + finishJevCallError');
  assert.equal(row.trigger, 'slice_verification_failed');
  assert.equal(row.source_attempt_id, 'a1');
  assert.equal(row.error_message, 'HTTP 401 Unauthorized');
  assert.equal(row.decision_json, null, 'no decision must be recorded on error');

  // last_jev_report_json and restore_action on attempt must be unchanged
  const run = store.getRun('run-err-1');
  assert.ok(run);
  assert.equal(run.lastJevReport, null, 'last_jev_report must stay null after error');
  const snap = store.getRunSnapshot('run-err-1');
  assert.ok(snap);
  const a1 = snap.attempts.find((a) => a.attemptId === 'a1');
  assert.ok(a1);
  assert.equal(a1.signals.restoreAction, 'none', 'attempt restore_action must be unchanged after error');
});

test('RunStore: two retries each get their own row; first error is preserved after second retry', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-jev-retry-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'retry-test',
    objective: 'Retry rows',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });
  store.createRun({
    runId: 'run-retry-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: null,
    worktreePath: dir,
    runBranch: 'relay/run/run-retry-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
  });

  // First retry: failure
  store.prepareJevCall({
    callId: 'retry-c1',
    runId: 'run-retry-1',
    sourceAttemptId: 'a1',
    parentCallId: null,
    trigger: 'worker_signal_anomaly',
    model: null,
    effort: null,
  });
  store.finishJevCallError('retry-c1', 'connection_timeout');

  // Second retry: success
  store.prepareJevCall({
    callId: 'retry-c2',
    runId: 'run-retry-1',
    sourceAttemptId: 'a1',
    parentCallId: null,
    trigger: 'worker_signal_anomaly',
    model: null,
    effort: null,
  });
  store.recordJevDecision({
    callId: 'retry-c2',
    runId: 'run-retry-1',
    sourceAttemptId: 'a1',
    decision: { action: 'continue_session', directive: 'keep going' },
    lastJevReport: { trigger: 'worker_signal_anomaly', decision: { action: 'continue_session' } },
    restoreAction: 'keep',
    restoredToSha: null,
  });

  const db = new DatabaseSync(store.dbPath);
  const rows = db.prepare(
    "SELECT call_id, error_message, decision_json FROM decision_calls WHERE run_id = ? ORDER BY rowid"
  ).all('run-retry-1') as Record<string, unknown>[];
  db.close();

  assert.equal(rows.length, 2, 'each retry must produce its own row');
  assert.equal((rows[0] as Record<string, unknown>).call_id, 'retry-c1');
  assert.equal((rows[0] as Record<string, unknown>).error_message, 'connection_timeout');
  assert.equal((rows[0] as Record<string, unknown>).decision_json, null, 'first error must not be overwritten');
  assert.equal((rows[1] as Record<string, unknown>).call_id, 'retry-c2');
  assert.ok((rows[1] as Record<string, unknown>).decision_json, 'second row must have decision');
  assert.equal((rows[1] as Record<string, unknown>).error_message, null);
});

test('ModelGateway: budget_exceeded before callback — no decision_calls row created', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-jev-budget-'));
  const store = new RunStore(path.join(dir, 'relay.sqlite'));
  t.after(async () => {
    store.close();
    await safeRm(dir);
  });

  const contract = normalizeTaskContract({
    taskId: 'budget-block-test',
    objective: 'Budget block test',
    slices: [{ sliceId: 's1', objective: 'One', skipVerification: true }],
  });
  store.createRun({
    runId: 'run-budget-1',
    repoRoot: dir,
    contractDir: null,
    contract,
    targetBranch: null,
    worktreePath: dir,
    runBranch: 'relay/run/run-budget-1',
    startBaselineSha: 'abc',
    initialPrompt: 'go',
  });

  const gateway = new ModelGateway({ store, budget: { maxTotalModelCalls: 0 } });

  const result = await gateway.invoke(
    { runId: 'run-budget-1', sliceId: 's1' },
    async () => {
      // This callback must NOT run when budget is 0
      store.prepareJevCall({
        callId: 'budget-call-1',
        runId: 'run-budget-1',
        sourceAttemptId: null,
        parentCallId: null,
        trigger: 'slice_verification_failed',
        model: null,
        effort: null,
      });
      return { ok: true };
    },
  );

  assert.equal(result.allowed, false, 'gateway must block when budget is exhausted');

  const db = new DatabaseSync(store.dbPath);
  const row = db.prepare(
    'SELECT COUNT(*) AS cnt FROM decision_calls WHERE run_id = ?'
  ).get('run-budget-1') as Record<string, unknown>;
  db.close();

  assert.equal(Number(row.cnt), 0, 'no decision_calls row must exist when budget blocked the call');
});

test('RunStore migration: v2 -> v3 -> v4 preserves rows and backfills kind=investigation to role=investigation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-mig-v2-v4-'));
  const dbPath = path.join(dir, 'relay.sqlite');
  t.after(async () => { await safeRm(dir); });
  const db = new DatabaseSync(dbPath);
  const ts = new Date().toISOString();
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, contract_dir TEXT,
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
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE decision_calls (
      call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'jev',
      source_attempt_id TEXT, parent_call_id TEXT, trigger TEXT NOT NULL,
      model TEXT, effort TEXT, decision_json TEXT, error_message TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    INSERT INTO runs (run_id,repo_root,worktree_path,run_branch,start_baseline_sha,status,created_at,updated_at)
    VALUES ('run-v2','/repo','/wt','br','sha1','running','${ts}','${ts}');
    INSERT INTO decision_calls (call_id,run_id,kind,trigger,created_at)
    VALUES ('c-jev','run-v2','jev','slice_transition','${ts}'),
           ('c-inv','run-v2','investigation','jev_investigate','${ts}');
    PRAGMA user_version = 2;
  `);
  db.close();

  const store = new RunStore(dbPath);
  try {
    const calls = store.listDecisionCalls('run-v2');
    assert.equal(calls.length, 2);
    assert.equal(calls.find((c) => c.callId === 'c-jev')?.role, 'jev');
    assert.equal(calls.find((c) => c.callId === 'c-inv')?.role, 'investigation');
  } finally {
    store.close();
  }

  const checkDb = new DatabaseSync(dbPath);
  const v = Number((checkDb.prepare('PRAGMA user_version').get() as Record<string, unknown>).user_version);
  const fk = checkDb.prepare('PRAGMA foreign_key_check').all();
  checkDb.close();
  assert.equal(v, 4);
  assert.equal(fk.length, 0);
});
