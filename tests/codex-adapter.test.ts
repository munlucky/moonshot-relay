import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexWorkerAdapter } from '../src/adapters/codex-adapter.js';
import { normalizeTaskContract } from '../src/contracts/task-contract.js';
import { ShellFactCollector } from '../src/core/fact-collector.js';
import { CodexJevJudge } from '../src/core/jev-judge.js';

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

test('CodexWorkerAdapter, CodexJevJudge & ShellFactCollector: pre-abort, turn.error, optional model, read-only Jev union, and bounded timeout', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-v2-adapter-'));
  t.after(() => safeRm(dir));

  // Bounded shell timeout on Windows with pipe detachment
  const collector = new ShellFactCollector();
  const startedAt = Date.now();
  const timeoutRes = await collector.runChecks({
    cwd: dir,
    phase: 'slice',
    specs: [{ command: 'node -e "setTimeout(()=>{}, 2500)"', timeoutMs: 50 }],
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(timeoutRes.checks[0]?.timedOut, true);
  assert.ok(elapsedMs < 800, `Expected bounded timeout (<800ms), got ${elapsedMs}ms`);

  const serverPath = path.join(dir, 'mock-codex.cjs');
  await writeFile(serverPath, `
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const log = process.argv[2];
    const mode = process.argv[3];
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      fs.appendFileSync(log, JSON.stringify({ method: m.method, params: m.params }) + '\\n');
      if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
      if (m.method === 'thread/start') { send({ id: m.id, result: { thread: { id: 't-1' } } }); return; }
      if (m.method === 'thread/archive') { send({ id: m.id, result: {} }); return; }
      if (m.method === 'turn/start') {
        send({ id: m.id, result: { turn: { id: 'u-1' } } });
        if (mode === 'failed') {
          send({
            method: 'turn/completed',
            params: {
              threadId: 't-1',
              turn: {
                id: 'u-1',
                status: 'failed',
                error: { message: 'Account quota exhausted', codexErrorInfo: 'UsageLimitExceeded' },
              },
            },
          });
          return;
        }
        if (mode === 'jev') {
          send({
            method: 'item/completed',
            params: {
              threadId: 't-1',
              turnId: 'u-1',
              item: {
                id: 'i-1',
                type: 'agentMessage',
                phase: 'final_answer',
                text: JSON.stringify({
                  decision: {
                    action: 'new_session',
                    workspace: 'keep',
                    directive: 'Export named helper cleanly',
                    note: {
                      approach: 'default export',
                      condition: 'test imports named export',
                      revisitIf: 'API switches to default export',
                    },
                  },
                }),
              },
            },
          });
          send({ method: 'turn/completed', params: { threadId: 't-1', turn: { id: 'u-1', status: 'completed' } } });
        }
      }
    });
  `, 'utf8');

  // Pre-aborted signal -> 0 RPCs
  const preAbortLog = path.join(dir, 'pre-abort.log');
  const preAbort = new AbortController();
  preAbort.abort();
  const preAbortAdapter = new CodexWorkerAdapter({
    executable: process.execPath,
    args: [serverPath, preAbortLog, 'failed'],
  });
  const preAbortOut = await preAbortAdapter.runTurn({
    runId: 'pre-abort',
    cwd: dir,
    prompt: 'never',
    signal: preAbort.signal,
  });
  assert.equal(preAbortOut.status, 'interrupted');
  assert.equal(preAbortOut.turnSettled, true);
  assert.equal(existsSync(preAbortLog), false);

  // Failed turn preserves turn.error & omits unspecified model
  const failLog = path.join(dir, 'fail.log');
  const failAdapter = new CodexWorkerAdapter({
    executable: process.execPath,
    args: [serverPath, failLog, 'failed'],
  });
  const failOut = await failAdapter.runTurn({ runId: 'fail', cwd: dir, prompt: 'fail' });
  assert.equal(failOut.status, 'failed');
  assert.equal(failOut.executionError?.code, 'UsageLimitExceeded');
  assert.equal(failOut.executionError?.message, 'Account quota exhausted');
  const failRpcs = (await readFile(failLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
  assert.equal(failRpcs.find((r) => r.method === 'thread/start')?.params.model, undefined);

  // CodexJevJudge runs read-only ephemeral turn and parses discriminated union JevDecision
  const jevLog = path.join(dir, 'jev.log');
  const jevAdapter = new CodexWorkerAdapter({
    executable: process.execPath,
    args: [serverPath, jevLog, 'jev'],
  });
  const judge = new CodexJevJudge({ runner: jevAdapter });
  const contract = normalizeTaskContract({
    objective: 'Export helper',
    slices: [{ sliceId: 's1', objective: 'Export fn', skipVerification: true }],
  });
  const decision = await judge.judge({
    runId: 'jev-1',
    worktreePath: dir,
    model: 'user-jev-model',
    effort: 'high',
    context: {
      target: 'jev',
      contract,
      activeSlice: contract.slices[0]!,
      completedSliceIds: [],
      startBaselineSha: '0000',
      verifiedCheckpointSha: null,
      conditionalNotes: [],
      directive: 'Diagnose failure',
    },
  });
  assert.equal(decision.action, 'new_session');
  if (decision.action === 'new_session') {
    assert.equal(decision.workspace, 'keep');
    assert.equal(decision.directive, 'Export named helper cleanly');
    assert.equal(decision.note?.approach, 'default export');
  }
  const jevRpcs = (await readFile(jevLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
  const threadStart = jevRpcs.find((r) => r.method === 'thread/start');
  assert.equal(threadStart?.params.sandbox, 'read-only');
  assert.equal(threadStart?.params.ephemeral, true);
  assert.equal(threadStart?.params.model, 'user-jev-model');

  // archiveThread sends initialize -> initialized -> thread/archive and closes cleanly
  const archiveLog = path.join(dir, 'archive.log');
  const archiveAdapter = new CodexWorkerAdapter({
    executable: process.execPath,
    args: [serverPath, archiveLog, 'ok'],
  });
  await archiveAdapter.archiveThread('t-archive-42', dir);
  const archiveRpcs = (await readFile(archiveLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
  assert.deepEqual(archiveRpcs.map((r) => r.method), ['initialize', 'initialized', 'thread/archive']);
  assert.equal(archiveRpcs[2]?.params.threadId, 't-archive-42');
});
