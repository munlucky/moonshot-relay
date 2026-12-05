import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AgyWorkerAdapter } from '../src/adapters/agy-adapter.js';
import { ClaudeWorkerAdapter } from '../src/adapters/claude-adapter.js';
import { runRelayCli } from '../src/cli/relay.js';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import { CodexJevJudge } from '../src/core/jev-judge.js';
import { RunStore } from '../src/storage/run-store.js';
import { createRunWorktree } from '../src/workspace/run-worktree.js';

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
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  await writeFile(path.join(dir, 'value.txt'), 'init');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
};

test('ClaudeWorkerAdapter: stream-json worker turn, resume, read-only Jev, and idle check', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-claude-'));
  t.after(() => safeRm(dir));

  const mockPath = path.join(dir, 'mock-claude.cjs');
  await writeFile(mockPath, `
    const fs = require('node:fs');
    const log = process.argv[2];
    const mode = process.argv[3];
    const cliArgs = process.argv.slice(4);
    let stdinData = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { stdinData += c; });
    process.stdin.on('end', () => {
      fs.writeFileSync(log, JSON.stringify({ cliArgs, stdinData }), 'utf8');
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      send({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' });
      if (mode === 'worker') {
        send({
          type: 'assistant',
          session_id: 'claude-sess-1',
          message: { usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 90 } },
        });
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'claude-sess-1',
          structured_output: { status: 'ready', summary: 'Claude finished slice' },
          usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 90 },
        });
        return;
      }
      if (mode === 'jev') {
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'claude-jev-1',
          structured_output: {
            decision: { action: 'pause_blocked', reason: 'Account usage limit exhausted' },
          },
        });
        return;
      }
      if (mode === 'quota_error') {
        send({
          type: 'assistant',
          session_id: 'claude-sess-1',
          message: { usage: { input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 40 } },
        });
        send({
          type: 'assistant',
          session_id: 'claude-sess-1',
          message: { usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
        });
        send({
          type: 'result',
          subtype: 'success',
          is_error: true,
          session_id: 'claude-sess-1',
          result: "You've hit your 5-hour limit",
          usage: { input_tokens: 16, cache_read_input_tokens: 453044, output_tokens: 3318 },
        });
        return;
      }
      if (mode === 'error_completed_reason') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-err-1',
          status: 'ERROR',
          finished_reason: 'completed',
          error: 'Quota limit reached',
        },
      });
      return;
    }
    if (mode === 'hang') {
        setTimeout(() => {}, 10000);
      }
    });
  `, 'utf8');

  // 1. Worker turn with resumeThreadId & model/effort
  const workerLog = path.join(dir, 'worker.json');
  const workerAdapter = new ClaudeWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, workerLog, 'worker'],
  });
  const out = await workerAdapter.runTurn({
    runId: 'c-1',
    cwd: dir,
    prompt: 'Implement feature X',
    resumeThreadId: 'prev-sess-9',
    model: 'sonnet',
    effort: 'high',
  });
  assert.equal(out.status, 'completed');
  assert.equal(out.turnSettled, true);
  assert.equal(out.threadId, 'claude-sess-1');
  assert.equal(out.signalStatus, 'valid');
  assert.equal(out.signal?.status, 'ready');
  assert.equal(out.usage?.contextTokens, 1500);
  const wRecorded = JSON.parse(await readFile(workerLog, 'utf8')) as { cliArgs: string[]; stdinData: string };
  assert.equal(wRecorded.stdinData, 'Implement feature X');
  assert.ok(wRecorded.cliArgs.includes('--permission-mode'));
  assert.ok(wRecorded.cliArgs.includes('bypassPermissions'));
  assert.ok(wRecorded.cliArgs.includes('--resume'));
  assert.ok(wRecorded.cliArgs.includes('prev-sess-9'));
  assert.ok(wRecorded.cliArgs.includes('--model'));
  assert.ok(wRecorded.cliArgs.includes('sonnet'));

  // 2. Read-only Jev turn via CodexJevJudge
  const jevLog = path.join(dir, 'jev.json');
  const jevAdapter = new ClaudeWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, jevLog, 'jev'],
  });
  const judge = new CodexJevJudge({ runner: jevAdapter });
  const contract = normalizeTaskContract({
    objective: 'Check quota block',
    slices: [{ sliceId: 's1', objective: 'Do work', skipVerification: true }],
  });
  const decision = await judge.judge({
    runId: 'c-jev',
    worktreePath: dir,
    context: {
      target: 'jev',
      contract,
      activeSlice: contract.slices[0]!,
      completedSliceIds: [],
      startBaselineSha: 'aaa',
      verifiedCheckpointSha: null,
      conditionalNotes: [],
      directive: 'Decide',
    },
  });
  assert.equal(decision.action, 'pause_blocked');
  const jRecorded = JSON.parse(await readFile(jevLog, 'utf8')) as { cliArgs: string[] };
  assert.ok(jRecorded.cliArgs.includes('plan'));
  assert.ok(jRecorded.cliArgs.includes('--disallowedTools'));
  assert.ok(jRecorded.cliArgs.includes('--no-session-persistence'));

  // 3. Quota error with subtype='success' & is_error=true maps to claude_turn_failed and preserves non-zero contextTokens
  const quotaLog = path.join(dir, 'quota.json');
  const quotaAdapter = new ClaudeWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, quotaLog, 'quota_error'],
  });
  const quotaOut = await quotaAdapter.runTurn({ runId: 'c-quota', cwd: dir, prompt: 'quota' });
  assert.equal(quotaOut.status, 'failed');
  assert.equal(quotaOut.executionError?.code, 'claude_turn_failed');
  assert.match(quotaOut.executionError?.message ?? '', /5-hour limit/);
  assert.equal(quotaOut.usage?.contextTokens, 1000);

  // 4. Idle check interrupts hung Claude process cleanly
  const hangLog = path.join(dir, 'hang.json');
  const hangAdapter = new ClaudeWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, hangLog, 'hang'],
    idleTimeoutMs: 120,
  });
  const hangOut = await hangAdapter.runTurn({ runId: 'c-hang', cwd: dir, prompt: 'hang' });
  assert.equal(hangOut.status, 'interrupted');
  assert.equal(hangOut.turnSettled, true);
  assert.equal(hangOut.executionError?.code, 'claude_turn_idle_timeout');
});

test('AgyWorkerAdapter: stream-json worker turn, conversation resume, read-only Jev, and idle check', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-agy-'));
  t.after(() => safeRm(dir));

  const mockPath = path.join(dir, 'mock-agy.cjs');
  await writeFile(mockPath, `
    const fs = require('node:fs');
    const log = process.argv[2];
    const mode = process.argv[3];
    const cliArgs = process.argv.slice(4);
    fs.writeFileSync(log, JSON.stringify({ cliArgs }), 'utf8');
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    send({ event: 'init', conversation_id: 'agy-conv-1', init: {} });
    if (mode === 'worker') {
      send({
        event: 'step_update',
        step_update: {
          conversation_id: 'agy-conv-1',
          step_index: 1,
          state: 'DONE',
          usage: { input_tokens: 2000, output_tokens: 80, cache_read_tokens: 500, total_tokens: 2080 },
        },
      });
      send({
        event: 'step_update',
        step_update: {
          conversation_id: 'agy-conv-1',
          step_index: 2,
          state: 'DONE',
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        },
      });
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-conv-1',
          status: 'SUCCESS',
          response: 'ok',
          structured_output: { status: 'ready', summary: 'Agy finished slice' },
          usage: { input_tokens: 4000, output_tokens: 160, cache_read_tokens: 500, total_tokens: 4160 },
        },
      });
      return;
    }
    if (mode === 'jev') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-jev-1',
          status: 'SUCCESS',
          structured_output: {
            decision: { action: 'continue_session', directive: 'Keep working', note: null },
          },
        },
      });
      return;
    }
    if (mode === 'error_completed_reason') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-err-1',
          status: 'ERROR',
          finished_reason: 'completed',
          error: 'Quota limit reached',
        },
      });
      return;
    }
    if (mode === 'hang') {
      setTimeout(() => {}, 10000);
    }
  `, 'utf8');

  const workerLog = path.join(dir, 'agy-worker.json');
  const workerAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, workerLog, 'worker'],
  });
  const out = await workerAdapter.runTurn({
    runId: 'a-1',
    cwd: dir,
    prompt: 'Implement via Agy',
    resumeThreadId: 'agy-prev-7',
    effort: 'medium',
  });
  assert.equal(out.status, 'completed');
  assert.equal(out.turnSettled, true);
  assert.equal(out.threadId, 'agy-conv-1');
  assert.equal(out.signalStatus, 'valid');
  assert.equal(out.signal?.status, 'ready');
  assert.equal(out.usage?.contextTokens, 2500);
  const wRecorded = JSON.parse(await readFile(workerLog, 'utf8')) as { cliArgs: string[] };
  assert.ok(wRecorded.cliArgs.includes('--mode'));
  assert.ok(wRecorded.cliArgs.includes('auto'));
  assert.ok(wRecorded.cliArgs.includes('--dangerously-skip-permissions'));
  assert.ok(wRecorded.cliArgs.includes('--conversation'));
  assert.ok(wRecorded.cliArgs.includes('agy-prev-7'));
  assert.ok(wRecorded.cliArgs.includes('--disable-slash-commands'));

  const jevLog = path.join(dir, 'agy-jev.json');
  const jevAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, jevLog, 'jev'],
  });
  const judge = new CodexJevJudge({ runner: jevAdapter });
  const contract = normalizeTaskContract({
    objective: 'Test Agy Jev',
    slices: [{ sliceId: 's1', objective: 'Do work', skipVerification: true }],
  });
  const decision = await judge.judge({
    runId: 'a-jev',
    worktreePath: dir,
    context: {
      target: 'jev',
      contract,
      activeSlice: contract.slices[0]!,
      completedSliceIds: [],
      startBaselineSha: 'aaa',
      verifiedCheckpointSha: null,
      conditionalNotes: [],
      directive: 'Decide',
    },
  });
  assert.equal(decision.action, 'continue_session');
  const jRecorded = JSON.parse(await readFile(jevLog, 'utf8')) as { cliArgs: string[] };
  assert.ok(jRecorded.cliArgs.includes('plan'));

  const errLog = path.join(dir, 'agy-err.json');
  const errAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, errLog, 'error_completed_reason'],
  });
  const errOut = await errAdapter.runTurn({ runId: 'a-err', cwd: dir, prompt: 'err' });
  assert.equal(errOut.status, 'failed');
  assert.equal(errOut.executionError?.code, 'agy_turn_failed');
  assert.match(errOut.executionError?.message ?? '', /Quota limit reached/);

  const hangLog = path.join(dir, 'agy-hang.json');
  const hangAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, hangLog, 'hang'],
    idleTimeoutMs: 120,
  });
  const hangOut = await hangAdapter.runTurn({ runId: 'a-hang', cwd: dir, prompt: 'hang' });
  assert.equal(hangOut.status, 'interrupted');
  assert.equal(hangOut.turnSettled, true);
  assert.equal(hangOut.executionError?.code, 'agy_turn_idle_timeout');
});

test('Nested relay worktree guard, --base-ref, RunStore agent migration, and relay clean CLI', async (t) => {
  const repo = await createRepo('relay-v2-guard-repo-');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-guard-state-'));
  t.after(async () => {
    await safeRm(stateDir);
    await safeRm(repo);
  });

  // 1. Legacy SQLite schema without `agent` column auto-migrates cleanly to default 'codex'
  const dbPath = path.join(stateDir, 'relay.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE runs (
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
  `);
  rawDb.close();

  const store = new RunStore(dbPath);
  t.after(() => store.close());

  const worktreesRoot = path.join(stateDir, 'worktrees');
  const wt1 = await createRunWorktree({
    repoRoot: repo,
    runId: 'run-first',
    worktreesRoot,
  });

  // 2. Passing a relay worktree as --repo must be rejected
  await assert.rejects(
    () => createRunWorktree({
      repoRoot: wt1.worktreePath,
      runId: 'run-nested',
      worktreesRoot,
    }),
    /nested_relay_worktree_forbidden/,
  );

  // 3. Building on an unlanded run via --base-ref from the original repo succeeds
  await writeFile(path.join(wt1.worktreePath, 'value.txt'), 'from-run-first');
  const commit1 = wt1.commitSettledAttempt({ settled: true, sliceId: 's1', attemptNumber: 1 });
  const wt2 = await createRunWorktree({
    repoRoot: repo,
    runId: 'run-second',
    worktreesRoot,
    baseRef: commit1.attemptCommitSha,
  });
  assert.equal(await readFile(path.join(wt2.worktreePath, 'value.txt'), 'utf8'), 'from-run-first');
  wt2.removeWorktree();

  // 4. Persist run with agent='claude' and test relay clean (refuses in-flight, removes settled)
  const contract = normalizeTaskContract({
    taskId: 'clean-test',
    objective: 'Test clean',
    slices: [{ sliceId: 's1', objective: 's1', skipVerification: true }],
  });
  store.createRun({
    runId: 'run-first',
    repoRoot: repo,
    contractDir: null,
    contract,
    targetBranch: 'main',
    worktreePath: wt1.worktreePath,
    runBranch: wt1.runBranch,
    startBaselineSha: wt1.startBaselineSha,
    initialPrompt: 'p',
    agent: 'claude',
  });
  assert.equal(store.getRunSnapshot('run-first')?.run.agent, 'claude');

  store.setInFlightAttempt('run-first', 'run-first-attempt-1');
  const blockedErrors: string[] = [];
  const blockedClean = await runRelayCli(
    ['clean', '--run-id', 'run-first', '--state-dir', stateDir, '--json'],
    { emitError: (e) => blockedErrors.push(e) },
  );
  assert.equal(blockedClean.exitCode, 1);
  assert.match(blockedErrors.join('\n'), /in-flight/i);
  assert.equal(existsSync(wt1.worktreePath), true);

  store.setInFlightAttempt('run-first', null);
  const okOut: string[] = [];
  const okClean = await runRelayCli(
    ['clean', '--run-id', 'run-first', '--state-dir', stateDir, '--json'],
    { emitOutput: (o) => okOut.push(o) },
  );
  assert.equal(okClean.exitCode, 0);
  assert.equal(existsSync(wt1.worktreePath), false);
});
