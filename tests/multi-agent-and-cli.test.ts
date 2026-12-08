import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AgyWorkerAdapter } from '../src/adapters/agy-adapter.js';
import { ClaudeWorkerAdapter } from '../src/adapters/claude-adapter.js';
import { QwenWorkerAdapter, resolveQwenInvocation } from '../src/adapters/qwen-adapter.js';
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
    if (mode === 'denied_empty') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-1',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      });
      return;
    }
    if (mode === 'denied_prose') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-2',
          status: 'SUCCESS',
          response: 'I will check git status first.',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      });
      return;
    }
    if (mode === 'denied_with_structured') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-3',
          status: 'SUCCESS',
          structured_output: { status: 'ready', summary: 'Completed despite blocked optional call' },
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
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
    if (mode === 'denied_empty') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-1',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      });
      return;
    }
    if (mode === 'denied_prose') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-2',
          status: 'SUCCESS',
          response: 'I will check git status first.',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      });
      return;
    }
    if (mode === 'denied_with_structured') {
      send({
        event: 'result',
        result: {
          conversation_id: 'agy-denied-3',
          status: 'SUCCESS',
          structured_output: { status: 'ready', summary: 'Completed despite blocked optional call' },
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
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
  assert.ok(jRecorded.cliArgs.includes('--mode'));
  assert.ok(jRecorded.cliArgs.includes('plan'));
  assert.ok(!jRecorded.cliArgs.includes('--disable-slash-commands'));
  assert.ok(!jRecorded.cliArgs.includes('--dangerously-skip-permissions'));
  const settingsFlagIndex = jRecorded.cliArgs.indexOf('--settings');
  assert.ok(settingsFlagIndex >= 0 && settingsFlagIndex + 1 < jRecorded.cliArgs.length);
  const parsedJevSettings = JSON.parse(jRecorded.cliArgs[settingsFlagIndex + 1]!) as {
    toolPermission?: string;
    permissions?: { deny?: string[] };
  };
  assert.equal(parsedJevSettings.toolPermission, 'always-proceed');
  assert.deepEqual(parsedJevSettings.permissions?.deny, [
    'write_file(*)',
    'command(*)',
    'execute_url(*)',
    'download_url(*)',
    'mcp(*)',
  ]);

  const deniedEmptyLog = path.join(dir, 'agy-denied-empty.json');
  const deniedEmptyJudge = new CodexJevJudge({
    runner: new AgyWorkerAdapter({
      executable: process.execPath,
      args: [mockPath, deniedEmptyLog, 'denied_empty'],
    }),
  });
  await assert.rejects(
    () => deniedEmptyJudge.judge({
      runId: 'a-denied-empty',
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
    }),
    /jev_judge_call_failed:agy_permission_denied:.*command \(Bash\)/,
  );

  const deniedProseLog = path.join(dir, 'agy-denied-prose.json');
  const deniedProseAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, deniedProseLog, 'denied_prose'],
  });
  const deniedProseOut = await deniedProseAdapter.runStructuredReadOnlyTurn({
    runId: 'a-denied-prose',
    cwd: dir,
    prompt: 'Decide',
    outputSchema: { type: 'object' },
  });
  assert.equal(deniedProseOut.ok, false);
  assert.equal(deniedProseOut.status, 'failed');
  assert.equal(deniedProseOut.rawText, null);
  assert.equal(deniedProseOut.error?.code, 'agy_permission_denied');
  assert.match(deniedProseOut.error?.message ?? '', /command \(Bash\)/);

  const deniedStructuredLog = path.join(dir, 'agy-denied-structured.json');
  const deniedStructuredAdapter = new AgyWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, deniedStructuredLog, 'denied_with_structured'],
  });
  const deniedStructuredOut = await deniedStructuredAdapter.runTurn({
    runId: 'a-denied-structured',
    cwd: dir,
    prompt: 'Finish',
  });
  assert.equal(deniedStructuredOut.status, 'completed');
  assert.equal(deniedStructuredOut.signalStatus, 'valid');
  assert.equal(deniedStructuredOut.signal?.summary, 'Completed despite blocked optional call');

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

test('QwenWorkerAdapter: stream-json worker turn, resume, read-only Jev, raw pass-through, and error object', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-qwen-'));
  t.after(() => safeRm(dir));

  const mockPath = path.join(dir, 'mock-qwen.cjs');
  await writeFile(mockPath, `
    const fs = require('node:fs');
    const log = process.argv[2];
    const mode = process.argv[3];
    const cliArgs = process.argv.slice(4);
    let stdinData = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { stdinData += c; });
    process.stdin.on('end', () => {
      fs.writeFileSync(
        log,
        JSON.stringify({
          cliArgs,
          stdinData,
          suppressYoloWarning: process.env.QWEN_CODE_SUPPRESS_YOLO_WARNING,
        }),
        'utf8',
      );
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      if (mode === 'worker') {
        send({
          type: 'assistant',
          session_id: 'qwen-sess-1',
          parent_tool_use_id: 'subagent-1',
          message: { usage: { input_tokens: 9999, output_tokens: 999 } },
        });
        send({
          type: 'assistant',
          session_id: 'qwen-sess-1',
          parent_tool_use_id: null,
          message: { usage: { input_tokens: 1000, cache_read_input_tokens: 250, output_tokens: 80 } },
        });
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'qwen-sess-1',
          result: JSON.stringify({ status: 'ready', summary: 'Qwen finished slice' }),
          usage: { input_tokens: 1000, cache_read_input_tokens: 250, output_tokens: 80 },
        });
        return;
      }
      if (mode === 'jev') {
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'qwen-jev-1',
          result: JSON.stringify({
            decision: { action: 'approve_completion', summary: 'Verified by Qwen Jev' },
          }),
        });
        return;
      }
      if (mode === 'raw_prose') {
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'qwen-sess-2',
          result: 'Here is my update:\\n{"status":"ready","summary":"wrapped in prose"}',
        });
        return;
      }
      if (mode === 'error_obj') {
        send({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          session_id: 'qwen-err-1',
          error: { message: 'Model backend unavailable' },
        });
        return;
      }
    });
  `, 'utf8');

  const log1 = path.join(dir, 'log1.json');
  const workerAdapter = new QwenWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, log1, 'worker'],
  });
  const res1 = await workerAdapter.runTurn({
    runId: 'r-qwen-1',
    cwd: dir,
    prompt: 'Implement feature',
    developerInstructions: 'Follow SOT strictly',
    model: 'qwen3-coder',
    resumeThreadId: 'qwen-prev-1',
  });

  assert.equal(res1.turnSettled, true);
  assert.equal(res1.status, 'completed');
  assert.equal(res1.threadId, 'qwen-sess-1');
  assert.equal(res1.signalStatus, 'valid');
  assert.deepEqual(res1.signal, { status: 'ready', summary: 'Qwen finished slice' });
  assert.equal(res1.usage?.contextTokens, 1250);

  const rec1 = JSON.parse(await readFile(log1, 'utf8')) as {
    cliArgs: string[];
    stdinData: string;
    suppressYoloWarning: string;
  };
  assert.equal(rec1.suppressYoloWarning, '1');
  assert.ok(rec1.cliArgs.includes('-o') && rec1.cliArgs.includes('stream-json'));
  assert.ok(rec1.cliArgs.includes('--approval-mode') && rec1.cliArgs.includes('yolo'));
  assert.ok(!rec1.cliArgs.includes('--safe-mode'));
  assert.ok(rec1.cliArgs.includes('-r') && rec1.cliArgs.includes('qwen-prev-1'));
  assert.ok(rec1.cliArgs.includes('-m') && rec1.cliArgs.includes('qwen3-coder'));
  assert.ok(rec1.cliArgs.includes('-p'));
  assert.match(rec1.stdinData, /\[System Instructions\]/);
  assert.match(rec1.stdinData, /\[Required Output JSON Schema\]/);
  assert.match(rec1.stdinData, /"enum": \[\s*"continue",\s*"ready",\s*"question"\s*\]/);

  const log2 = path.join(dir, 'log2.json');
  const jevAdapter = new QwenWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, log2, 'jev'],
    agentPrefix: 'ade',
    agentLabel: 'Ade',
  });
  const judge = new CodexJevJudge({ runner: jevAdapter });
  const contract = normalizeTaskContract({
    taskId: 't-qwen',
    objective: 'Final review',
    slices: [{ sliceId: 's1', objective: 's1', skipVerification: true }],
  });
  const decision = await judge.judge({
    runId: 'r-qwen-1',
    worktreePath: dir,
    context: {
      target: 'jev',
      contract,
      activeSlice: null,
      completedSliceIds: ['s1'],
      startBaselineSha: 'abc',
      verifiedCheckpointSha: 'def',
      lastAttemptCommitSha: 'def',
      trigger: 'final_acceptance_review',
      conditionalNotes: [],
      directive: 'Final review',
    },
  });
  assert.deepEqual(decision, { action: 'approve_completion', summary: 'Verified by Qwen Jev' });
  const rec2 = JSON.parse(await readFile(log2, 'utf8')) as { cliArgs: string[]; stdinData: string };
  assert.ok(rec2.cliArgs.includes('--approval-mode') && rec2.cliArgs.includes('plan'));
  assert.ok(rec2.cliArgs.includes('--safe-mode'));
  assert.ok(!rec2.cliArgs.includes('-r'));
  assert.match(rec2.stdinData, /approve_completion/);

  const log3 = path.join(dir, 'log3.json');
  const proseAdapter = new QwenWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, log3, 'raw_prose'],
  });
  const res3 = await proseAdapter.runTurn({ runId: 'r-qwen-2', cwd: dir, prompt: 'Test raw pass-through' });
  assert.equal(res3.signalStatus, 'invalid');
  assert.equal(res3.rawMessage, 'Here is my update:\n{"status":"ready","summary":"wrapped in prose"}');

  const log4 = path.join(dir, 'log4.json');
  const errAdapter = new QwenWorkerAdapter({
    executable: process.execPath,
    args: [mockPath, log4, 'error_obj'],
    agentPrefix: 'ade',
    agentLabel: 'Ade',
  });
  const res4 = await errAdapter.runTurn({ runId: 'r-qwen-3', cwd: dir, prompt: 'Test error' });
  assert.equal(res4.status, 'failed');
  assert.equal(res4.executionError?.code, 'error_during_execution');
  assert.equal(res4.executionError?.message, 'Model backend unavailable');
});

test('resolveQwenInvocation: resolves Windows npm .cmd wrapper to node script and falls back to ComSpec', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-qwen-win-'));
  t.after(() => safeRm(dir));

  const binDir = path.join(dir, 'bin');
  const pkgDir = path.join(binDir, 'node_modules', 'ade-cli');
  await mkdir(pkgDir, { recursive: true });
  const entryJs = path.join(pkgDir, 'cli-entry.js');
  await writeFile(entryJs, 'console.log("ok");\n', 'utf8');

  const adeCmd = path.join(binDir, 'ade.cmd');
  await writeFile(
    adeCmd,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\ade-cli\\cli-entry.js" %*\r\n',
    'utf8',
  );

  const resolvedNpm = await resolveQwenInvocation({
    executable: 'ade',
    args: ['-o', 'stream-json'],
    cwd: dir,
    env: { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT' },
    platform: 'win32',
    nodeExecPath: 'C:\\node\\node.exe',
  });
  assert.equal(resolvedNpm.executable, 'C:\\node\\node.exe');
  assert.deepEqual(resolvedNpm.args, [entryJs, '-o', 'stream-json']);

  const plainCmd = path.join(binDir, 'plain-ade.cmd');
  await writeFile(plainCmd, '@ECHO off\r\necho custom wrapper\r\n', 'utf8');
  const resolvedFallback = await resolveQwenInvocation({
    executable: 'plain-ade',
    args: ['-o', 'stream-json'],
    cwd: dir,
    env: { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    platform: 'win32',
  });
  assert.equal(resolvedFallback.executable, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(resolvedFallback.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(resolvedFallback.args[3]?.toLowerCase(), plainCmd.toLowerCase());
  assert.deepEqual(resolvedFallback.args.slice(4), ['-o', 'stream-json']);
});

test('CLI: --agent ade uses MOONSHOT_RELAY_ADE_BIN and persists agent=ade across run and status', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-ade-cli-'));
  t.after(() => safeRm(dir));

  const repo = await createRepo('relay-v2-ade-repo-');
  t.after(() => safeRm(repo));

  const stateDir = path.join(dir, 'state');
  const contractDir = path.join(dir, 'contract');
  await mkdir(contractDir, { recursive: true });
  await writeFile(path.join(contractDir, 'SOT.md'), '# Objective\nUpdate value.txt\n', 'utf8');
  await writeFile(path.join(contractDir, 'ExecPlan.md'), '## Slice s1\nUpdate value.txt\n', 'utf8');
  await writeFile(
    path.join(contractDir, 'verification-contract.yaml'),
    'taskId: ade-cli-test\nslices:\n  s1:\n    skipVerification: true\n',
    'utf8',
  );

  const mockAde = path.join(dir, 'mock-ade.cjs');
  await writeFile(mockAde, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const isPlan = args.includes('plan');
    let stdin = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { stdin += c; });
    process.stdin.on('end', () => {
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      if (isPlan) {
        send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'ade-jev-1',
          result: JSON.stringify({
            decision: { action: 'approve_completion', summary: 'Ade verified completion' },
          }),
        });
        return;
      }
      fs.writeFileSync('value.txt', 'updated-by-ade', 'utf8');
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'ade-worker-1',
        result: JSON.stringify({ status: 'ready', summary: 'Ade updated value.txt' }),
      });
    });
  `, 'utf8');

  const out: string[] = [];
  const err: string[] = [];
  const res = await runRelayCli(
    [
      'run',
      '--repo', repo,
      '--contract', contractDir,
      '--state-dir', stateDir,
      '--run-id', 'ade-run-1',
      '--agent', 'ade',
      '--json',
    ],
    {
      env: { ...process.env, MOONSHOT_RELAY_ADE_BIN: mockAde },
      emitOutput: (line) => out.push(line),
      emitError: (line) => err.push(line),
    },
  );

  assert.equal(res.exitCode, 0, err.join('\n'));
  const payload = JSON.parse(out[0] ?? '{}') as { agent?: string; status?: string };
  assert.equal(payload.agent, 'ade');
  assert.equal(payload.status, 'completed');

  const statusOut: string[] = [];
  const statusRes = await runRelayCli(
    ['status', '--run-id', 'ade-run-1', '--state-dir', stateDir, '--json'],
    { emitOutput: (line) => statusOut.push(line) },
  );
  assert.equal(statusRes.exitCode, 0);
  const statusPayload = JSON.parse(statusOut[0] ?? '{}') as { agent?: string; status?: string };
  assert.equal(statusPayload.agent, 'ade');
  assert.equal(statusPayload.status, 'completed');
});
