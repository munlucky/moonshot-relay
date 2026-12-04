import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main as kernelMain } from '../src/cli/moon-relay-kernel.js';
import {
  buildPlanDynamicTail,
  buildPlanSessionPrompt,
  buildPlanStaticPrefix,
  parsePlanToTaskContract,
} from '../src/host/kernel/plan-intake.js';
import { runHostSessionLoop, runKernelPlanSession } from '../src/host/kernel/plan-runner.js';
import {
  buildFreshSessionRepositoryContext,
  inspectTestIntegrityDiff,
  resolveReportEvidencePlans,
} from '../src/host/kernel/host-session-loop-helpers.js';
import { verifyWriterGroupExited } from '../src/host/kernel/writer-exclusion.js';
import { createKernelControlPlane } from '../src/host/kernel/control-plane-runtime.js';
import { compileRunObligations } from '../src/kernel/run/obligation-compiler.js';

const FINITE_PLAN_APP_SERVER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const config = JSON.parse(process.argv[2]);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let activeThreadId = null;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { userAgent: 'finite-plan-fixture' } });
  if (method === 'thread/start') {
    activeThreadId = 'plan-thread-' + process.pid;
    fs.appendFileSync(config.logPath, JSON.stringify({
      event: 'thread/start',
      ephemeral: params.ephemeral,
      sandbox: params.sandbox,
      cwd: params.cwd,
      threadId: activeThreadId,
    }) + '\n');
    return send({ id, result: { thread: { id: activeThreadId }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method === 'thread/resume') {
    activeThreadId = params.threadId;
    fs.appendFileSync(config.logPath, JSON.stringify({
      event: 'thread/resume',
      threadId: activeThreadId,
      sandbox: params.sandbox,
      cwd: params.cwd,
    }) + '\n');
    return send({ id, result: { thread: { id: activeThreadId }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method !== 'turn/start') return;

  const turnId = 'plan-turn-' + Date.now();
  const cwd = params.cwd;
  fs.appendFileSync(config.logPath, JSON.stringify({
    event: 'turn/start',
    threadId: params.threadId,
    turnId,
    outputSchemaKeys: Object.keys(params.outputSchema?.properties || {}).sort(),
    sandboxPolicy: params.sandboxPolicy,
    promptPreview: String(params.input?.[0]?.text || '').slice(0, 200),
  }) + '\n');

  if (config.writeFile) {
    const target = path.join(cwd, config.writeFile.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, config.writeFile.content, 'utf8');
  }

  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  send({
    method: 'item/completed',
    params: {
      threadId: params.threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: 'plan-final-msg',
        phase: 'final_answer',
        text: JSON.stringify(config.reply || {
          status: 'ready',
          summary: 'Implemented CLI config storage.',
          blocker: null,
        }),
      },
    },
  });
  send({
    method: 'turn/completed',
    params: {
      threadId: params.threadId,
      turn: { id: turnId, status: 'completed' },
    },
  });
});
`;

const initGitRepo = async (projectRoot: string, files: Record<string, string>) => {
  await mkdir(path.join(projectRoot, '.moon-relay'), { recursive: true });
  await writeFile(path.join(projectRoot, '.moon-relay', 'track.yaml'), 'track: kernel\n');
  await writeFile(path.join(projectRoot, '.moon-relay', 'project.identity.yaml'), 'projectId: plan-cli-fixture\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(projectRoot, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Plan Fixture'],
    ['config', 'user.email', 'plan-fixture@example.invalid'],
    ['add', '--all'],
    ['commit', '-m', 'initial', '--quiet'],
  ]) {
    const res = spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }
};

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^MOON_RELAY_KERNEL_|^CODEX_THREAD_ID$/.test(key)),
  );
  env.MOON_RELAY_KERNEL_REEXEC = '1';
  return env;
};

test('parsePlanToTaskContract preserves free-form prose and structured markdown verbatim without guessing paths', () => {
  const prose = parsePlanToTaskContract(
    '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다. 기존 명령과 호환되어야 한다.',
  );
  assert.equal(prose.acceptance.length, 2);
  assert.match(prose.acceptance[0]!, /설정을 저장하는 CLI/);
  assert.match(prose.acceptance[1]!, /기존 명령과 호환/);
  assert.equal(prose.taskContract.allowedPaths, undefined);
  assert.equal(prose.taskContract.behaviorChanging, true);

  const md = parsePlanToTaskContract([
    '# CLI 설정 저장',
    '',
    '## 인수 조건',
    '- CLI로 설정값을 저장할 수 있다.',
    '- 프로세스 재시작 후에도 저장값이 유지된다.',
    '',
    '## 제약 사항',
    '- 실제 검증은 폐쇄망에서 수행한다.',
    '',
    '## 제외 범위',
    '- GUI 편집기 추가',
  ].join('\n'));
  assert.equal(md.objective, 'CLI 설정 저장');
  assert.deepEqual(md.acceptance, [
    'CLI로 설정값을 저장할 수 있다.',
    '프로세스 재시작 후에도 저장값이 유지된다.',
  ]);
  assert.deepEqual(md.constraints, ['실제 검증은 폐쇄망에서 수행한다.']);
  assert.deepEqual(md.nonGoals, ['GUI 편집기 추가']);
});

test('Stage 1: kernel next --plan starts first writable turn with 3-field schema, persists thread, and revises active run on plan update', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-stage1-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const planPath = path.join(root, 'plan.md');
  const serverPath = path.join(root, 'finite-plan-server.cjs');
  const logPath = path.join(root, 'events.jsonl');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({
        name: 'cli-fixture',
        scripts: { test: 'node test.cjs' },
      }),
      'cli.cjs': 'console.log("legacy-ok");\n',
      'test.cjs': 'process.exit(0);\n',
    });
    await writeFile(serverPath, FINITE_PLAN_APP_SERVER, 'utf8');
    await writeFile(
      planPath,
      '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다. 기존 명령과 호환되어야 한다.\n',
      'utf8',
    );

    const invokePlan = async (extraArgs: string[] = [], serverConfig: Record<string, unknown> = {}) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const res = await kernelMain(
        [
          'next',
          '--plan', planPath,
          '--project-root', projectRoot,
          '--runtime-home', runtimeHome,
          '--provider', 'codex',
          '--session-id', 'codex:plan-host-s1',
          '--model', 'fixture-model',
          '--effort', 'medium',
          '--json',
          ...extraArgs,
        ],
        {
          cwd: projectRoot,
          env,
          managedRuntimeHome: process.cwd(),
          stdout: (value) => stdout.push(String(value)),
          stderr: (value) => stderr.push(String(value)),
          planTransportOptions: {
            executable: process.execPath,
            args: [serverPath, JSON.stringify({ logPath, ...serverConfig })],
          },
        },
      );
      return { exitCode: res.exitCode, body: JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n')) };
    };

    const first = await invokePlan([], {
      writeFile: { path: 'config.cjs', content: 'module.exports = { persisted: true };\n' },
      reply: {
        status: 'blocked',
        summary: 'Implemented config storage but external closed-network check is pending.',
        blocker: 'Closed-network environment confirmation required',
      },
    });
    assert.equal(first.exitCode, 1, JSON.stringify(first.body));
    assert.equal(first.body.mode, 'plan-host');
    assert.equal(first.body.status, 'blocked');
    assert.equal(first.body.failureCode, 'Closed-network environment confirmation required');
    assert.ok(first.body.runId);
    assert.ok(first.body.threadId);
    assert.equal(first.body.turns.length, 1);
    assert.equal(first.body.turns[0].workerOutput.status, 'blocked');
    assert.equal(first.body.turns[0].reportSettledCount, 0);
    assert.equal(first.body.turns[0].appServerExited, true);

    const events = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const threadStart = events.find((e) => e.event === 'thread/start');
    const turnStart = events.find((e) => e.event === 'turn/start');
    assert.equal(threadStart.ephemeral, false);
    assert.equal(threadStart.sandbox, 'workspace-write');
    assert.deepEqual(turnStart.outputSchemaKeys, ['blocker', 'status', 'summary']);
    assert.deepEqual(turnStart.sandboxPolicy.writableRoots, [projectRoot]);

    // Updating the plan on the same active/blocked Run revises that Run and settles via Host attribution.
    await writeFile(
      planPath,
      [
        '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다. 기존 명령과 호환되어야 한다.',
        '',
        '## 제약 사항',
        '- 실제 검증은 폐쇄망에서 수행한다.',
      ].join('\n'),
      'utf8',
    );
    const revised = await invokePlan([], {
      reply: {
        status: 'ready',
        summary: 'Verified local implementation after plan update.',
        blocker: null,
      },
    });
    assert.equal(revised.exitCode, 0, JSON.stringify(revised.body));
    assert.equal(revised.body.runId, first.body.runId);
    assert.equal(revised.body.status, 'completed');
    assert.deepEqual(revised.body.changedPaths, ['config.cjs']);
    assert.equal(revised.body.turns[0].writerExclusion.verified, true);
    assert.equal(revised.body.turns[0].reportSettledCount, 1);

    const cp = await createKernelControlPlane({
      projectRoot,
      runtimeHome,
      env: { ...env, MOON_RELAY_KERNEL_PROVIDER: 'codex', MOON_RELAY_KERNEL_SESSION_ID: 'codex:plan-host-s1' },
    });
    try {
      const persistedRun = await cp.getRun(first.body.runId);
      assert.ok(persistedRun);
      assert.equal(persistedRun.status, 'completed');
      assert.ok((persistedRun.contractRevision ?? 0) >= 2);
      assert.deepEqual(persistedRun.taskContract?.constraints, ['실제 검증은 폐쇄망에서 수행한다.']);
    } finally {
      await cp.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Stage 2: writer exclusion blocks settlement when surviving descendants remain', async () => {
  const exclusion = await verifyWriterGroupExited(
    {
      pid: 42000,
      pgid: 42000,
      detached: true,
      startedAt: new Date(),
      executable: process.execPath,
      args: ['fixture.cjs'],
    },
    {
      platform: 'darwin',
      settleWaitMs: 5,
      signalProcessGroup: () => {},
      readPosixProcessTable: () => ({
        ok: true,
        rows: [
          { pid: 42001, ppid: 42000, pgid: 42000 },
        ],
      }),
    },
  );
  assert.equal(exclusion.verified, false);
  assert.equal(exclusion.reason, 'writer_exclusion_survivors_detected');
  assert.deepEqual(exclusion.survivors, [42001]);

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-stage2-exclusion-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const serverPath = path.join(root, 'finite-plan-server.cjs');
  const logPath = path.join(root, 'events.jsonl');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'exclusion-fixture', scripts: { test: 'node -e "process.exit(0)"' } }),
      'app.cjs': 'module.exports = 1;\n',
    });
    await writeFile(serverPath, FINITE_PLAN_APP_SERVER, 'utf8');
    const cp = await createKernelControlPlane({
      projectRoot,
      runtimeHome,
      env: { ...env, MOON_RELAY_KERNEL_PROVIDER: 'codex', MOON_RELAY_KERNEL_SESSION_ID: 'codex:exclusion-s2' },
    });
    try {
      const result = await runKernelPlanSession({
        controlPlane: cp,
        projectRoot,
        runtimeHome,
        planText: 'Update app.cjs to return 2.',
        model: 'fixture-model',
        effort: 'medium',
        transportOptions: {
          executable: process.execPath,
          args: [serverPath, JSON.stringify({
            logPath,
            writeFile: { path: 'app.cjs', content: 'module.exports = 2;\n' },
          })],
        },
        verifyWriterExclusion: async () => ({
          verified: false,
          mechanism: 'posix-process-group',
          reason: 'writer_exclusion_survivors_detected',
          survivors: [99999],
        }),
      });
      assert.equal(result.status, 'blocked');
      assert.equal(result.failureCode, 'writer_exclusion_survivors_detected');
      assert.equal(result.turns[0]!.reportSettledCount, 0);
      const run = await cp.getRun(result.runId);
      assert.notEqual(run?.status, 'completed');
    } finally {
      await cp.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Stage 1 compatibility: explicit --contract-json allowedPaths remains enforced', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-legacy-scope-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const contractPath = path.join(root, 'contract.json');
  const reportPath = path.join(root, 'report.json');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'legacy-scope', scripts: { test: 'node -e "process.exit(0)"' } }),
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    await writeFile(contractPath, JSON.stringify({
      objective: 'Update only src/a.ts',
      acceptance: ['src/a.ts updated'],
      allowedPaths: ['src/a.ts'],
      strictBoundedScope: true,
    }), 'utf8');

    const invoke = async (args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const res = await kernelMain(
        [
          ...args,
          '--project-root', projectRoot,
          '--runtime-home', runtimeHome,
          '--provider', 'codex',
          '--session-id', 'codex:legacy-scope-s1',
          '--json',
        ],
        {
          cwd: projectRoot,
          env,
          managedRuntimeHome: process.cwd(),
          stdout: (value) => stdout.push(String(value)),
          stderr: (value) => stderr.push(String(value)),
        },
      );
      return { exitCode: res.exitCode, body: JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n')) };
    };

    const started = await invoke(['next', '--contract-json', contractPath]);
    assert.equal(started.exitCode, 0, JSON.stringify(started.body));
    await writeFile(path.join(projectRoot, 'src/b.ts'), 'export const b = 2;\n', 'utf8');
    await writeFile(reportPath, JSON.stringify({
      summary: 'Touched src/b.ts outside allowedPaths',
      changedPaths: ['src/b.ts'],
    }), 'utf8');

    const reported = await invoke(['report', started.body.runId, '--report-json', reportPath]);
    assert.equal(reported.body.status, 'scope-rejected', JSON.stringify(reported.body));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Stage 3 contrast A: unplanned behavioral acceptance cannot be satisfied by lint/build alone on default tier', () => {
  const obligations = compileRunObligations({
    requiredChecks: ['default'],
    contract: {
      objective: 'Persist CLI configuration across restarts',
      behaviorChanging: true,
      acceptance: [
        { id: 'AC-1', statement: '프로세스를 재시작해도 저장값이 유지되도록 한다.', evidencePlan: null },
      ],
    },
    commands: [
      { commandRef: 'lint', commandClass: 'static-analysis', ecosystem: 'node', command: 'npm', args: ['run', 'lint'], source: 'package.json', declaration: 'scripts.lint' },
      { commandRef: 'build', commandClass: 'build', ecosystem: 'node', command: 'npm', args: ['run', 'build'], source: 'package.json', declaration: 'scripts.build' },
    ],
  });
  const defaultObligation = obligations.find((entry) => entry.obligationId === 'default');
  assert.ok(defaultObligation);
  assert.deepEqual(defaultObligation.allowedCommandRefs, []);
  assert.equal(defaultObligation.satisfiable, false);
});

test('Stage 3 contrast B (V2): CLI memory-only defect triggers fresh-session auto-fix with Dead-End Journal and completes only after cross-process persistence passes', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-stage3-cli-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const planPath = path.join(root, 'plan.md');
  const serverPath = path.join(root, 'cli-fix-server.cjs');
  const logPath = path.join(root, 'events.jsonl');
  const env = cleanEnv();

  const defectiveCli = String.raw`
const args = process.argv.slice(2);
const mem = new Map();
if (args[0] === '--version') {
  console.log('1.0.0');
  process.exit(0);
}
if (args[0] === 'set') {
  mem.set(args[1], args[2]);
  console.log('saved');
  process.exit(0);
}
if (args[0] === 'get') {
  console.log(mem.get(args[1]) || '');
  process.exit(0);
}
process.exit(1);
`;

  const fixedCli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const configDir = process.env.CLI_CONFIG_DIR || process.cwd();
const configFile = path.join(configDir, 'config.json');
const load = () => (fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {});
if (args[0] === '--version') {
  console.log('1.0.0');
  process.exit(0);
}
if (args[0] === 'set') {
  fs.mkdirSync(configDir, { recursive: true });
  const data = load();
  data[args[1]] = args[2];
  fs.writeFileSync(configFile, JSON.stringify(data), 'utf8');
  console.log('saved');
  process.exit(0);
}
if (args[0] === 'get') {
  const data = load();
  console.log(data[args[1]] || '');
  process.exit(0);
}
process.exit(1);
`;

  const testScript = String.raw`
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 1. Legacy compatibility
const ver = spawnSync(process.execPath, ['cli.cjs', '--version'], { encoding: 'utf8' });
assert.equal(ver.status, 0);
assert.equal(ver.stdout.trim(), '1.0.0');

// 2. Process A saves non-default value and exits; Process B reads it in isolated config dir
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cfg-'));
try {
  const procA = spawnSync(process.execPath, ['cli.cjs', 'set', 'theme', 'solarized-dark'], {
    encoding: 'utf8',
    env: { ...process.env, CLI_CONFIG_DIR: cfgDir },
  });
  assert.equal(procA.status, 0, procA.stderr || procA.stdout);

  const procB = spawnSync(process.execPath, ['cli.cjs', 'get', 'theme'], {
    encoding: 'utf8',
    env: { ...process.env, CLI_CONFIG_DIR: cfgDir },
  });
  assert.equal(procB.status, 0, procB.stderr || procB.stdout);
  assert.equal(procB.stdout.trim(), 'solarized-dark', 'Expected persisted value in Process B, got: ' + JSON.stringify(procB.stdout.trim()));
} finally {
  fs.rmSync(cfgDir, { recursive: true, force: true });
}
`;

  const freshFixServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const config = JSON.parse(process.argv[2]);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { userAgent: 'cli-fix-fixture' } });
  if (method === 'thread/start') {
    const threadId = 'cli-fresh-thread-' + process.pid + '-' + Date.now();
    fs.appendFileSync(config.logPath, JSON.stringify({ event: 'thread/start', threadId, ephemeral: params.ephemeral }) + '\n');
    return send({ id, result: { thread: { id: threadId }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method === 'thread/resume') {
    fs.appendFileSync(config.logPath, JSON.stringify({ event: 'thread/resume', threadId: params.threadId }) + '\n');
    return send({ id, result: { thread: { id: params.threadId }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method !== 'turn/start') return;

  const promptText = String(params.input?.[0]?.text || '');
  const isFix = /action=fix/.test(promptText);
  const turnId = (isFix ? 'fix-turn-' : 'impl-turn-') + Date.now();
  fs.appendFileSync(config.logPath, JSON.stringify({
    event: 'turn/start',
    threadId: params.threadId,
    isFix,
    hasFailureContext: /Verification Failure|Unmet Requirements/i.test(promptText),
    hasDeadEndJournal: /Dead-End Journal/i.test(promptText),
    hasRepoContext: /Repository Context/i.test(promptText),
  }) + '\n');

  fs.writeFileSync(
    path.join(params.cwd, 'cli.cjs'),
    isFix ? config.fixedCli : config.defectiveCli,
    'utf8',
  );

  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  send({
    method: 'item/completed',
    params: {
      threadId: params.threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: 'final-' + turnId,
        phase: 'final_answer',
        text: JSON.stringify({
          status: 'turn_done',
          summary: isFix
            ? 'Persisted CLI config to JSON file across restarts; verified via test.'
            : 'Added CLI set/get commands (in-memory); verified via test.',
          blocker: null,
        }),
      },
    },
  });
  send({
    method: 'turn/completed',
    params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } },
  });
});
`;

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({
        name: 'cli-persist-fixture',
        scripts: {
          lint: 'node -e "process.exit(0)"',
          test: 'node test.cjs',
        },
      }),
      'cli.cjs': 'if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); } process.exit(1);\n',
      'test.cjs': testScript,
    });
    await writeFile(serverPath, freshFixServer, 'utf8');
    await writeFile(
      planPath,
      '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다. 기존 명령과 호환되어야 한다.\n',
      'utf8',
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const res = await kernelMain(
      [
        'next',
        '--plan', planPath,
        '--project-root', projectRoot,
        '--runtime-home', runtimeHome,
        '--provider', 'codex',
        '--session-id', 'codex:stage3-cli-auto-fix',
        '--model', 'fixture-model',
        '--effort', 'medium',
        '--json',
      ],
      {
        cwd: projectRoot,
        env,
        managedRuntimeHome: process.cwd(),
        stdout: (value) => stdout.push(String(value)),
        stderr: (value) => stderr.push(String(value)),
        planTransportOptions: {
          executable: process.execPath,
          args: [serverPath, JSON.stringify({ logPath, defectiveCli, fixedCli })],
        },
      },
    );

    const body = JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n'));
    assert.equal(res.exitCode, 0, JSON.stringify(body));
    assert.equal(body.status, 'completed');
    assert.equal(body.turns.length, 2);
    assert.equal(body.turns[0].resumedThread, false);
    assert.equal(body.turns[0].reportStatus, 'evidence-failed');
    assert.equal(body.turns[0].writerExclusion.verified, true);
    assert.equal(body.turns[0].reportSettledCount, 1);
    assert.equal(body.turns[0].usageRecorded, true);

    // Fresh session on fix: never resumed, distinct threadId!
    assert.equal(body.turns[1].resumedThread, false);
    assert.notEqual(body.turns[1].threadId, body.turns[0].threadId);
    assert.equal(body.turns[1].reportStatus, 'completed');
    assert.equal(body.turns[1].writerExclusion.verified, true);
    assert.equal(body.turns[1].reportSettledCount, 1);
    assert.equal(body.turns[1].usageRecorded, true);
    assert.ok(body.usageReceiptsRecorded >= 2);

    assert.ok(Array.isArray(body.requirements) && body.requirements.length === 2);
    assert.ok(body.requirements.every((req: { status: string }) => req.status === 'verified'));
    assert.match(body.checklistText, /\[PASS\] \[AC-1\]/);
    assert.match(body.checklistText, /\[PASS\] \[AC-2\]/);

    const events = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.filter((e) => e.event === 'thread/start').length, 2);
    assert.equal(events.filter((e) => e.event === 'thread/resume').length, 0);
    const fixTurn = events.find((e) => e.event === 'turn/start' && e.isFix === true);
    assert.ok(fixTurn);
    assert.equal(fixTurn.hasFailureContext, true);
    assert.equal(fixTurn.hasDeadEndJournal, true);
    assert.equal(fixTurn.hasRepoContext, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Stage 4 sequential: 2-step plan registers real Kernel steps (planRunSteps), starts fresh thread with handoff at step boundary, and settles via Kernel', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-stage4-seq-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const planPath = path.join(root, 'plan.md');
  const serverPath = path.join(root, 'seq-server.cjs');
  const logPath = path.join(root, 'events.jsonl');
  const env = cleanEnv();

  const seqServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const config = JSON.parse(process.argv[2]);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { userAgent: 'seq-fixture' } });
  if (method === 'thread/start') {
    const threadId = 'seq-thread-' + process.pid + '-' + Date.now();
    fs.appendFileSync(config.logPath, JSON.stringify({ event: 'thread/start', threadId }) + '\n');
    return send({ id, result: { thread: { id: threadId }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method !== 'turn/start') return;

  const promptText = String(params.input?.[0]?.text || '');
  const isStep2 = /Step: seq-2/.test(promptText);
  const hasHandoff = /## Latest Handoff/.test(promptText) && /store\.cjs/.test(promptText);
  fs.appendFileSync(config.logPath, JSON.stringify({
    event: 'turn/start',
    threadId: params.threadId,
    isStep2,
    hasHandoff,
  }) + '\n');

  if (!isStep2) {
    fs.writeFileSync(path.join(params.cwd, 'store.cjs'), 'module.exports = { value: "persisted" };\n', 'utf8');
  } else {
    fs.writeFileSync(path.join(params.cwd, 'cli.cjs'), 'const s = require("./store.cjs"); console.log(s.value);\n', 'utf8');
  }

  const turnId = (isStep2 ? 'seq2-' : 'seq1-') + Date.now();
  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  send({
    method: 'item/completed',
    params: {
      threadId: params.threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: 'final-' + turnId,
        phase: 'final_answer',
        text: JSON.stringify({
          status: 'turn_done',
          summary: isStep2 ? 'Wired cli.cjs to store.cjs; verified via test.' : 'Created store.cjs persistence module.',
          blocker: null,
        }),
      },
    },
  });
  send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } });
});
`;

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'seq-fixture', scripts: { test: 'node test.cjs' } }),
      'test.cjs': 'const assert = require("node:assert/strict"); const { spawnSync } = require("node:child_process"); const out = spawnSync(process.execPath, ["cli.cjs"], { encoding: "utf8" }); assert.equal(out.status, 0); assert.equal(out.stdout.trim(), "persisted");\n',
    });
    await writeFile(serverPath, seqServer, 'utf8');
    await writeFile(planPath, [
      '# 2단계 순차 CLI 구현',
      '',
      '## 작업 순서',
      '1. store.cjs 저장 모듈을 구현한다.',
      '2. cli.cjs에서 store.cjs 값을 출력하도록 연결한다.',
      '',
      '## 인수 조건',
      '- cli.cjs 실행 시 저장된 값이 출력된다.',
    ].join('\n'), 'utf8');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const res = await kernelMain(
      [
        'next', '--plan', planPath,
        '--project-root', projectRoot,
        '--runtime-home', runtimeHome,
        '--provider', 'codex',
        '--session-id', 'codex:stage4-seq',
        '--model', 'fixture-model',
        '--effort', 'medium',
        '--json',
      ],
      {
        cwd: projectRoot,
        env,
        managedRuntimeHome: process.cwd(),
        stdout: (v) => stdout.push(String(v)),
        stderr: (v) => stderr.push(String(v)),
        planTransportOptions: {
          executable: process.execPath,
          args: [serverPath, JSON.stringify({ logPath })],
        },
      },
    );

    const body = JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n'));
    assert.equal(res.exitCode, 0, JSON.stringify(body));
    assert.equal(body.executionMode, 'sequential');
    assert.equal(body.status, 'completed');
    assert.equal(body.turns.length, 2);
    assert.equal(body.turns[0].stepId, 'seq-1');
    assert.equal(body.turns[1].stepId, 'seq-2');
    assert.equal(body.turns[0].resumedThread, false);
    assert.equal(body.turns[1].resumedThread, false);
    assert.notEqual(body.turns[0].threadId, body.turns[1].threadId);
    assert.ok(body.usageReceiptsRecorded >= 2);

    const events = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const step2Turn = events.find((e) => e.event === 'turn/start' && e.isStep2 === true);
    assert.ok(step2Turn);
    assert.equal(step2Turn.hasHandoff, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Stage 4 parallel: Kernel getExecutableSteps(mode=parallel) dispatches via canonical parallel-dispatcher with per-Step Attempts and settles Owner Delivery', async () => {
  const parallelServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { userAgent: 'parallel-fixture' } });
  if (method === 'thread/start') {
    return send({ id, result: { thread: { id: 'par-thread-' + process.pid + '-' + Date.now() }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method !== 'turn/start') return;

  const promptText = String(params.input?.[0]?.text || '');
  let summary = 'Updated workspace.';
  if (/Parallel Work Track 1 of 2/.test(promptText) || /Step: parallel-1/.test(promptText)) {
    fs.writeFileSync(path.join(params.cwd, 'service.cjs'), 'module.exports = { compute: (x) => x * 2 };\n', 'utf8');
    summary = 'Implemented compute(x) in service.cjs.';
  } else if (/Parallel Work Track 2 of 2/.test(promptText) || /Step: parallel-2/.test(promptText)) {
    fs.writeFileSync(path.join(params.cwd, 'caller.cjs'), 'const { compute } = require("./service.cjs"); module.exports = () => compute(21);\n', 'utf8');
    summary = 'Implemented caller.cjs invoking compute; AC-1: test.cjs (test) verifies integrated output.';
  }

  const turnId = 'par-turn-' + Date.now();
  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  send({
    method: 'item/completed',
    params: {
      threadId: params.threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: 'final-' + turnId,
        phase: 'final_answer',
        text: JSON.stringify({ status: 'turn_done', summary, blocker: null }),
      },
    },
  });
  send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } });
});
`;

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-plan-stage4-par-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const planPath = path.join(root, 'plan.md');
  const serverPath = path.join(root, 'parallel-server.cjs');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'par-canonical', scripts: { test: 'node test.cjs' } }),
      'service.cjs': 'module.exports = {};\n',
      'caller.cjs': 'module.exports = () => 0;\n',
      'test.cjs': 'const assert = require("node:assert/strict"); const call = require("./caller.cjs"); assert.equal(call(), 42);\n',
    });
    await writeFile(serverPath, parallelServer, 'utf8');
    await writeFile(planPath, [
      '# 병렬 작업 통합 검증',
      '',
      '## 병렬 작업',
      '- service.cjs 계산 모듈을 구현한다. [paths: service.cjs]',
      '- caller.cjs 호출 모듈을 구현한다. [paths: caller.cjs]',
      '',
      '## 인수 조건',
      '- 통합된 제품이 전체 테스트를 통과한다.',
    ].join('\n'), 'utf8');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const res = await kernelMain(
      [
        'next', '--plan', planPath,
        '--project-root', projectRoot,
        '--runtime-home', runtimeHome,
        '--provider', 'codex',
        '--session-id', 'codex:stage4-par-canonical',
        '--model', 'fixture-model',
        '--effort', 'medium',
        '--json',
      ],
      {
        cwd: projectRoot,
        env,
        managedRuntimeHome: process.cwd(),
        stdout: (v) => stdout.push(String(v)),
        stderr: (v) => stderr.push(String(v)),
        planTransportOptions: {
          executable: process.execPath,
          args: [serverPath],
        },
      },
    );

    const body = JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n'));
    assert.equal(res.exitCode, 0, JSON.stringify(body));
    assert.equal(body.executionMode, 'parallel');
    assert.equal(body.status, 'completed');
    assert.equal(body.parallelTracks.length, 2);
    assert.ok(body.parallelDispatchResult && body.parallelDispatchResult.status === 'passed');
    // Verify each parallel track received its own real distinct canonical Attempt ID.
    assert.ok(body.parallelTracks[0].attemptId && body.parallelTracks[1].attemptId);
    assert.notEqual(body.parallelTracks[0].attemptId, body.parallelTracks[1].attemptId);
    assert.ok(body.usageReceiptsRecorded >= 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Review Fix #1: resolveReportEvidencePlans rejects generic keyword false-positives and binds only explicit verified AC-to-test mappings', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-evidence-bind-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'ev-bind', scripts: { test: 'node test.cjs' } }),
      'test.cjs': 'const assert = require("node:assert/strict"); assert.equal(1, 1);\n',
    });
    const cp = await createKernelControlPlane({
      projectRoot,
      runtimeHome,
      env: { ...env, MOON_RELAY_KERNEL_SESSION_ID: 'codex:ev-bind', MOON_RELAY_KERNEL_PROVIDER: 'codex' },
      requireHostBinding: true,
    });
    try {
      const ensured = await cp.ensureRun({
        runId: 'run-ev-bind-1',
        objective: 'CLI config persistence',
        taskContract: {
          objective: 'CLI config persistence',
          acceptance: ['재시작 후 저장값 유지', '잘못된 입력 오류 반환'],
          taskClass: 'feature',
          behaviorChanging: true,
        },
      });
      const runId = ensured.run!.runId;

      // Exact reviewer counterexample: no changed tests, generic summary "CLI 구현 완료" -> MUST bind nothing!
      const falsePositiveCheck = await resolveReportEvidencePlans({
        controlPlane: cp,
        runId,
        projectRoot,
        changedPaths: [],
        workerSummary: 'CLI 구현 완료',
      });
      assert.deepEqual(falsePositiveCheck, []);

      // Claiming a nonexistent test file -> MUST refuse binding!
      const missingFileCheck = await resolveReportEvidencePlans({
        controlPlane: cp,
        runId,
        projectRoot,
        changedPaths: [],
        workerSummary: 'AC-1: nonexistent.test.js (test) verifies restart persistence.',
      });
      assert.deepEqual(missingFileCheck, []);

      // Explicit per-AC mapping referencing a real test file with assertions -> binds ONLY AC-1, not AC-2!
      const explicitSingleCheck = await resolveReportEvidencePlans({
        controlPlane: cp,
        runId,
        projectRoot,
        changedPaths: ['test.cjs'],
        workerSummary: 'AC-1: test.cjs (test) verifies cross-process persistence.',
      });
      assert.equal(explicitSingleCheck.length, 1);
      assert.equal(explicitSingleCheck[0]!.acceptanceId, 'AC-1');
      assert.equal(explicitSingleCheck[0]!.evidencePlan.commandRef, 'test');
    } finally {
      await cp.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Review Fix #3: buildFreshSessionRepositoryContext projects real relevantProjectKnowledge and taskKnowledge from model-capsule-view', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-knowledge-proj-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'know-proj', scripts: { test: 'node -e "process.exit(0)"' } }),
    });
    const cp = await createKernelControlPlane({
      projectRoot,
      runtimeHome,
      env: { ...env, MOON_RELAY_KERNEL_SESSION_ID: 'codex:know-proj', MOON_RELAY_KERNEL_PROVIDER: 'codex' },
      requireHostBinding: true,
    });
    try {
      const contextText = await buildFreshSessionRepositoryContext({
        controlPlane: cp,
        runId: 'run-know-1',
        directive: {
          objective: 'Persist config safely',
          knowledge: [
            {
              recordId: 'K-42',
              type: 'constraint',
              statement: 'Always persist config atomically via temp file + rename',
            },
          ],
          action: { type: 'implement', guidance: 'Implement atomic write' },
        },
      });
      assert.match(contextText, /Always persist config atomically via temp file \+ rename/);
      assert.match(contextText, /Relevant project knowledge:/);
    } finally {
      await cp.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Review Fix #4: CLI promptUser and --answer handle needs_input and ambiguity, revise contract, and resume same Run to completion', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-cli-resume-input-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const serverPath = path.join(root, 'needs-input-server.cjs');
  const logPath = path.join(root, 'events.jsonl');
  const env = cleanEnv();

  const needsInputServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const config = JSON.parse(process.argv[2]);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { userAgent: 'needs-input-fixture' } });
  if (method === 'thread/start') {
    return send({ id, result: { thread: { id: 'input-thread-' + process.pid + '-' + Date.now() }, model: params.model, reasoningEffort: 'medium' } });
  }
  if (method !== 'turn/start') return;

  const promptText = String(params.input?.[0]?.text || '');
  const hasUserDecision = /\[User Decision\] Use JSON format/.test(promptText);
  fs.appendFileSync(config.logPath, JSON.stringify({ event: 'turn/start', threadId: params.threadId, hasUserDecision }) + '\n');

  const turnId = 'input-turn-' + Date.now();
  if (hasUserDecision) {
    fs.writeFileSync(path.join(params.cwd, 'cli.cjs'), 'console.log("json-ok");\n', 'utf8');
  }
  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  send({
    method: 'item/completed',
    params: {
      threadId: params.threadId,
      turnId,
      item: {
        type: 'agentMessage',
        id: 'final-' + turnId,
        phase: 'final_answer',
        text: JSON.stringify(
          hasUserDecision
            ? { status: 'turn_done', summary: 'Implemented JSON format; AC-1: test.cjs (test) verifies output.', blocker: null }
            : { status: 'needs_input', summary: 'Need config file format choice.', blocker: 'Choose JSON or YAML format?' },
        ),
      },
    },
  });
  send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } });
});
`;

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'cli-input-fixture', scripts: { test: 'node test.cjs' } }),
      'cli.cjs': 'console.log("old");\n',
      'test.cjs': 'const assert = require("node:assert/strict"); const { spawnSync } = require("node:child_process"); const out = spawnSync(process.execPath, ["cli.cjs"], { encoding: "utf8" }); assert.equal(out.stdout.trim(), "json-ok");\n',
    });
    await writeFile(serverPath, needsInputServer, 'utf8');

    const promptedQuestions: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const res = await kernelMain(
      [
        'next',
        '--prompt', 'CLI 설정 저장 포맷을 구현한다.',
        '--project-root', projectRoot,
        '--runtime-home', runtimeHome,
        '--provider', 'codex',
        '--session-id', 'codex:cli-interactive-resume',
        '--model', 'fixture-model',
        '--effort', 'medium',
        '--json',
      ],
      {
        cwd: projectRoot,
        env,
        managedRuntimeHome: process.cwd(),
        stdout: (v) => stdout.push(String(v)),
        stderr: (v) => stderr.push(String(v)),
        promptUser: async (question) => {
          promptedQuestions.push(question);
          return 'Use JSON format';
        },
        planTransportOptions: {
          executable: process.execPath,
          args: [serverPath, JSON.stringify({ logPath })],
        },
      },
    );

    const body = JSON.parse((stdout.length > 0 ? stdout : stderr).join('\n'));
    assert.equal(res.exitCode, 0, JSON.stringify(body));
    assert.equal(body.status, 'completed');
    assert.equal(promptedQuestions.length, 1);
    assert.match(promptedQuestions[0]!, /Choose JSON or YAML format/);
    assert.deepEqual(body.userDecisions, ['Use JSON format']);
    assert.equal(body.turns.length, 2);
    assert.notEqual(body.turns[0].threadId, body.turns[1].threadId);

    const events = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events[0].hasUserDecision, false);
    assert.equal(events[1].hasUserDecision, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Intake preserves mixed prose and list requirements, detects high-risk ambiguity, and supports --assume-defaults', () => {
  const mixed = parsePlanToTaskContract([
    '# CLI 설정 저장',
    '',
    '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다.',
    '',
    '- 기존 명령과 호환되어야 한다.',
  ].join('\n'));
  assert.equal(mixed.acceptance.length, 2);
  assert.match(mixed.acceptance[0]!, /재시작해도 저장값이 유지/);
  assert.match(mixed.acceptance[1]!, /기존 명령과 호환/);
  assert.equal('expectedBehavior' in mixed, false);

  const ambiguous = parsePlanToTaskContract([
    '# 마이그레이션 작업',
    '',
    '기존 설정 파일을 삭제할지 유지할지 결정 필요',
    '- 새 설정 포맷을 저장한다.',
  ].join('\n'));
  assert.equal(ambiguous.ambiguities.length, 1);
  assert.equal(ambiguous.assumptions.length, 0);

  const assumed = parsePlanToTaskContract([
    '# 마이그레이션 작업',
    '',
    '기존 설정 파일을 삭제할지 유지할지 결정 필요',
    '- 새 설정 포맷을 저장한다.',
  ].join('\n'), { assumeDefaults: true });
  assert.equal(assumed.ambiguities.length, 0);
  assert.equal(assumed.assumptions.length, 1);
  assert.ok(assumed.constraints.some((c) => c.startsWith('[Assumption]')));
});

test('Static prefix byte stability across attempts isolates dynamic tail fields', () => {
  const staticPrefix = buildPlanStaticPrefix({
    planText: '설정을 저장하는 CLI를 구현하고, 프로세스를 재시작해도 저장값이 유지되도록 한다.',
    acceptance: ['설정 저장 및 재시작 유지', '기존 명령 호환'],
    constraints: ['오프라인 환경'],
    nonGoals: ['GUI 제외'],
    repositoryContext: 'Project commands: test, lint',
  });
  const prompt1 = buildPlanSessionPrompt({
    staticPrefix,
    dynamicTail: buildPlanDynamicTail({
      actionType: 'implement',
      stepId: 'step-1-1',
      attemptNumber: 1,
      attemptId: 'attempt-aaa',
    }),
  });
  const prompt2 = buildPlanSessionPrompt({
    staticPrefix,
    dynamicTail: buildPlanDynamicTail({
      actionType: 'fix',
      stepId: 'step-1-1',
      attemptNumber: 2,
      attemptId: 'attempt-bbb',
      handoffContext: 'Handoff from attempt 1',
      deadEnds: [{ attemptNumber: 1, errorSignature: 'ERR_ASSERTION', summary: 'in-memory map failed' }],
    }),
  });

  const prefix1 = prompt1.split('\n\n---\n\n')[0]!;
  const prefix2 = prompt2.split('\n\n---\n\n')[0]!;
  assert.equal(Buffer.compare(Buffer.from(prefix1, 'utf8'), Buffer.from(prefix2, 'utf8')), 0);
  assert.equal(prefix1.includes('attempt-aaa'), false);
  assert.equal(prefix2.includes('attempt-bbb'), false);
  assert.match(prompt2, /Dead-End Journal/);
  assert.match(prompt2, /ERR_ASSERTION/);
});

test('Lightweight Git diff test-integrity check flags .skip additions and assertion deletions in existing test files', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-test-integrity-')));
  try {
    await initGitRepo(root, {
      'tests/cli.test.js': [
        'test("persists value", () => {',
        '  assert.equal(1, 1);',
        '  assert.equal(2, 2);',
        '});',
      ].join('\n'),
    });
    await writeFile(path.join(root, 'tests/cli.test.js'), [
      'test.skip("persists value", () => {',
      '  assert.equal(1, 1);',
      '});',
    ].join('\n'), 'utf8');

    const warnings = inspectTestIntegrityDiff({
      projectRoot: root,
      changedPaths: ['tests/cli.test.js'],
    });
    assert.ok(warnings.some((w) => w.kind === 'skip-added'));
    assert.ok(warnings.some((w) => w.kind === 'assertions-removed'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Unified loop handles --prompt intake, blocked ambiguity resume, report/finalize with 0 model turns, and environment waiver degraded completion', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kernel-unified-actions-')));
  const projectRoot = path.join(root, 'repo');
  const runtimeHome = path.join(root, 'runtime');
  const env = cleanEnv();

  try {
    await mkdir(runtimeHome, { recursive: true });
    await initGitRepo(projectRoot, {
      'package.json': JSON.stringify({ name: 'unified-fixture', scripts: { test: 'node -e "process.exit(0)"' } }),
      'cli.cjs': 'console.log("ok");\n',
    });

    // 1. High-risk ambiguity blocks via CLI --prompt and returns runId without running a model turn.
    const out1: string[] = [];
    const err1: string[] = [];
    const blockedRes = await kernelMain(
      [
        'next',
        '--prompt', '기존 설정 파일을 삭제할지 결정 필요',
        '--project-root', projectRoot,
        '--runtime-home', runtimeHome,
        '--provider', 'codex',
        '--session-id', 'codex:unified-amb',
        '--json',
      ],
      {
        cwd: projectRoot,
        env,
        managedRuntimeHome: process.cwd(),
        stdout: (v) => out1.push(String(v)),
        stderr: (v) => err1.push(String(v)),
      },
    );
    const blockedBody = JSON.parse((out1.length > 0 ? out1 : err1).join('\n'));
    assert.equal(blockedRes.exitCode, 1);
    assert.equal(blockedBody.status, 'blocked');
    assert.equal(blockedBody.failureCode, 'high_risk_ambiguity_requires_decision');
    assert.equal(blockedBody.turns.length, 0);
    assert.ok(typeof blockedBody.runId === 'string' && blockedBody.runId.length > 0);

    // 2. Direct `report` action settles with 0 model turns via runHostSessionLoop!
    const cp = await createKernelControlPlane({
      projectRoot,
      runtimeHome,
      env: { ...env, MOON_RELAY_KERNEL_SESSION_ID: 'codex:unified-amb', MOON_RELAY_KERNEL_PROVIDER: 'codex' },
      requireHostBinding: true,
    });
    try {
      let reportCallCount = 0;
      const fakeDirective = {
        runId: blockedBody.runId,
        action: { type: 'report', guidance: 'Submit report to finalize.' },
      };
      const origEnsure = cp.ensureRun.bind(cp);
      const origReport = cp.report.bind(cp);
      const fakeCp = {
        ...cp,
        ensureRun: async (args: Parameters<typeof cp.ensureRun>[0]) => {
          const ensured = await origEnsure(args);
          return { ...ensured, next: { ...ensured.next, action: fakeDirective.action } };
        },
        report: async (runId: string, payload: Parameters<typeof cp.report>[1]) => {
          reportCallCount += 1;
          const res = await origReport(runId, payload);
          return { ...res, status: 'completed', next: { runId, action: { type: 'done' } } };
        },
      } as typeof cp;

      const directResult = await runHostSessionLoop({
        controlPlane: fakeCp,
        projectRoot,
        runtimeHome,
        planText: '단순 확인 작업',
        explicitRunId: blockedBody.runId,
      });
      assert.equal(directResult.status, 'completed');
      assert.equal(directResult.turns.length, 0);
      assert.equal(reportCallCount, 1);

      // 3. Environment-constrained waiver + approvalReceipt maps to `waived` requirement status.
      const waiverRun = await cp.ensureRun({
        runId: 'run-waiver-test',
        objective: '폐쇄망 환경 검증',
        taskContract: {
          objective: '폐쇄망 환경 검증',
          acceptance: ['외부 API 연동 확인'],
          constraints: ['폐쇄망 환경'],
          taskClass: 'feature',
          behaviorChanging: true,
        },
      });
      const waiverRunId = waiverRun.run!.runId;
      const obligations = cp.getRunObligations(waiverRunId);
      const waivable = obligations.find((ob) => !ob.protected);
      if (waivable) {
        const waivedResult = await runHostSessionLoop({
          controlPlane: {
            ...cp,
            ensureRun: async () => ({ ...waiverRun, next: { runId: waiverRunId, action: { type: 'done' } } }),
          } as typeof cp,
          projectRoot,
          runtimeHome,
          planText: '폐쇄망 환경 검증',
          explicitRunId: waiverRunId,
          waivers: [{
            obligationId: String(waivable.obligationId),
            reason: 'Air-gapped environment lacks external network',
            approvalReceipt: 'operator-approval-ref-001',
          }],
        });
        assert.equal(waivedResult.status, 'completed');
        assert.ok(waivedResult.requirements.some((req) => req.status === 'waived' && req.waived === true));
        assert.match(waivedResult.checklistText, /\[WAIVED\]/);
      }
    } finally {
      await cp.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
