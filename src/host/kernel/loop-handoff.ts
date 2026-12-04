import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteText } from '../../kernel/durable-write.js';
import { sanitizePersistentText } from '../../shared/persistent-sanitizer.js';
import type { createKernelControlPlane } from './control-plane-runtime.js';
import type { CodexAppServerTransport, CodexAppServerTurn, CodexAppServerTurnResult } from './codex-app-server-transport.js';
import { createHostRoutingBridge } from './host-routing.js';
import { buildTurnPromptEnvelope } from './turn-dispatcher.js';
import { buildUsageReceipt } from './usage-receipt.js';
import { observeWorkspaceIdentity } from './workspace/workspace-identity.js';

type ControlPlane = Awaited<ReturnType<typeof createKernelControlPlane>>;
type RecordValue = Record<string, unknown>;
type Report = Awaited<ReturnType<ControlPlane['report']>>;
type Boundary = { file: string; runId: string; stepId: string; identity: string; digest?: string };
type Deferred = { status: 'deferred'; reason: string };
type LoopContinuation = Deferred
  | { status: 'continued'; cleanup: Deferred; turn: CodexAppServerTurnResult }
  | { status: 'failed'; reason: string; retryable: false; cleanup: Deferred; turn: CodexAppServerTurnResult | null };
type LoopTurn = Omit<CodexAppServerTurn, 'cwd' | 'writableWorker' | 'executionOwner' | 'onNativeExecution' | 'toolPolicy'>;
export type KernelCodexLoopHost = {
  transport: CodexAppServerTransport;
  prepareTurn(next: RecordValue): LoopTurn;
  onContinuation?(event: { runId: string; stepId: string; result: LoopContinuation }): void;
};
export type LoopDeadEndEntry = {
  attemptNumber?: number;
  attemptId?: string;
  stepId?: string;
  errorSignature: string;
  summary: string;
  expected?: string | null;
  observed?: string | null;
};
type Notes = {
  decisions?: string[];
  rejectedApproaches?: string[];
  remainingRisks?: string[];
  deadEnds?: readonly LoopDeadEndEntry[];
};
const record = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const records = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const deferred = (reason: string) => ({ status: 'deferred' as const, reason });
const inFlight = new Set<string>();
const consumed = new WeakMap<CodexAppServerTransport, string>();

async function observe(
  controlPlane: ControlPlane,
  runId: string,
  { allowFailedStep = false }: { allowFailedStep?: boolean } = {},
) {
  const status = await controlPlane.status(runId);
  if (!status || !('run' in status)) return null;
  const { run, workAuthority, trustAuthority } = status;
  const step = workAuthority?.currentWorkUnit;
  const stepExecutable = Boolean(step && (step.state === 'ready' || (allowFailedStep && step.state === 'failed')));
  if (run.status !== 'active' || !run.workspaceId || !step || !stepExecutable
    || !run.ownerBindingId || run.ownerBindingId !== controlPlane.getRunOwnerBindingId(runId)) return null;
  const lease = controlPlane.stateStore.getLease(runId);
  if ((lease && Date.parse(lease.expiresAt) > Date.now())
    || controlPlane.stateStore.getWorkspaceMutationLockV2(run.workspaceId)
    || controlPlane.getHostRoutingSnapshot(runId).stepAttempts.some(attempt =>
      ['started', 'reported', 'verifying'].includes(attempt.status))) return null;

  const workspace = observeWorkspaceIdentity({ projectRoot: controlPlane.projectRoot });
  if (workspace.identity !== run.currentWorkspaceIdentity || !workspace.changedPaths) return null;
  const snapshot = {
    runId, projectId: run.projectId, worktreeId: run.worktreeId, workspaceId: run.workspaceId,
    ownerBindingId: run.ownerBindingId, contractRevision: run.contractRevision,
    contractDigest: run.taskContract?.digest ?? null, planRevision: run.planRevision,
    mutationRevision: run.mutationRevision, cursor: workAuthority.cursor, state: run.state,
    workspaceIdentity: workspace.identity,
  };
  return { snapshot, run, workAuthority, trustAuthority, workspace, step };
}

const list = (values: readonly unknown[], empty: string) => values.length
  ? values.map(value => `- ${sanitizePersistentText(value).replaceAll(/[\r\n]+/g, ' ').replaceAll('<', '&lt;')}`).join('\n')
  : `- ${empty}`;
const noteLines = (values: unknown) => Array.isArray(values) ? values.filter(value => typeof value === 'string' && value.trim()) : [];
const noteEnd = '\n<!-- End of decision history -->\n';
const HANDOFF_CONTEXT_BYTES = 8 * 1024;
const HANDOFF_SECTION_BYTES = 2 * 1024;
const HANDOFF_LINE_BYTES = 1024;
const handoffInstruction = 'Use the attached handoff as context. Follow the canonical Kernel work directive and current evidence.\n\n';

function clipUtf8(text: string, maxBytes: number) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const bytes = Buffer.from(text);
  const ellipsis = '…';
  let end = maxBytes - Buffer.byteLength(ellipsis);
  // Move the cut to the start of any character split by the byte limit.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + ellipsis;
}

function handoffContext(markdown: string, { file, digest }: { file: string; digest: string }) {
  const full = handoffInstruction + markdown;
  if (Buffer.byteLength(full) <= HANDOFF_CONTEXT_BYTES) return full;

  const sections = new Map(markdown.replace(noteEnd, '\n').split(/(?=^## )/mu)
    .filter(section => section.startsWith('## '))
    .map(section => {
      const [heading, ...lines] = section.trimEnd().split('\n');
      return [heading, lines] as const;
    }));
  let excerpt = handoffInstruction + 'Handoff excerpt. Full decisions and evidence references are in the verified runtime artifact '
    + `reports/loop-handoffs/${path.basename(file)} (digest ${digest}).`;
  for (const [heading, newestFirst] of [
    ['## Next work', false],
    ['## Failed hypotheses / Dead-End Journal (advisory)', true],
    ['## Decision history (advisory)', true],
    ['## Remaining risks (advisory)', false],
    ['## Settled work', true],
    ['## Task', false],
    ['## Kernel evidence', false],
  ] as const) {
    const lines = sections.get(heading);
    const remaining = HANDOFF_CONTEXT_BYTES - Buffer.byteLength(excerpt);
    if (!lines?.length || remaining < Buffer.byteLength(heading) + 8) continue;
    if (newestFirst) lines.reverse();
    const section = `\n\n${heading}\n${lines.map(line => clipUtf8(line, HANDOFF_LINE_BYTES)).join('\n')}`;
    excerpt += clipUtf8(section, Math.min(remaining, HANDOFF_SECTION_BYTES));
  }
  return excerpt;
}

async function readArtifact(file: string) {
  const stored = await readFile(file, 'utf8');
  const match = /^<!-- Kernel loop handoff v1 ([0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64}) -->\n/u.exec(stored);
  if (!match) return null;
  const markdown = stored.slice(match[0].length);
  const [, lineage, identity, digest] = match;
  if (!lineage || !identity || !digest || digest !== hash(lineage + identity + markdown)) return null;
  return { lineage, identity, digest, markdown };
}

const deadEndEnd = '\n<!-- End of dead-end journal -->\n';

const formatDeadEndLine = (entry: LoopDeadEndEntry): string => {
  const parts = [
    entry.attemptNumber ? `attempt #${entry.attemptNumber}` : null,
    entry.stepId ? `step=${entry.stepId}` : null,
    `error=${entry.errorSignature}`,
    `tried=${entry.summary}`,
    entry.expected ? `expected=${entry.expected}` : null,
    entry.observed ? `observed=${entry.observed}` : null,
  ].filter(Boolean);
  return `Dead-End — ${parts.join(' | ')}`;
};

// The existing Report owns settlement and the continuation. The file only
// carries context, including claims supplied separately by the model or operator.
export async function saveKernelLoopHandoff({
  controlPlane,
  runtimeHome,
  runId,
  report,
  summary,
  notes,
  boundaryMode = 'step-transition',
}: {
  controlPlane: ControlPlane;
  runtimeHome: string;
  runId: string;
  report: Report | RecordValue;
  summary?: unknown;
  notes?: Notes;
  boundaryMode?: 'step-transition' | 'any-continuation';
}) {
  const result = record(report);
  const prior = record(result.step);
  const next = record(result.next);
  const action = record(next.action);
  const nextStep = record(action.step);
  const actionType = String(action.type || '');
  const anyContinuation = boundaryMode === 'any-continuation';

  if (result.runId !== runId || result.idempotentReplay) {
    return { handoff: deferred('no_settled_loop_boundary') };
  }
  if (!anyContinuation) {
    if (prior.state !== 'passed' || actionType !== 'implement' || prior.stepId === nextStep.stepId) {
      return { handoff: deferred('no_settled_loop_boundary') };
    }
  } else if (!['implement', 'fix', 'review'].includes(actionType)) {
    return { handoff: deferred('no_settled_loop_boundary') };
  }

  const state = await observe(controlPlane, runId, { allowFailedStep: anyContinuation }).catch(() => null);
  if (!state) {
    return { handoff: deferred('loop_boundary_changed') };
  }
  if (!anyContinuation) {
    if (state.step.stepId !== nextStep.stepId
      || typeof prior.stepId !== 'string' || !state.workAuthority.progress.completedWorkUnitIds.includes(prior.stepId)
      || state.snapshot.mutationRevision !== record(record(next.workAuthority).run).mutationRevision
      || state.snapshot.contractRevision !== record(record(next.workAuthority).task).contractRevision
      || state.snapshot.planRevision !== record(record(next.workAuthority).run).planRevision) {
      return { handoff: deferred('loop_boundary_changed') };
    }
  } else if (nextStep.stepId && state.step.stepId !== nextStep.stepId) {
    return { handoff: deferred('loop_boundary_changed') };
  }
  const lineage = hash(JSON.stringify([runId, state.run.projectId, state.run.worktreeId]));
  const file = path.join(runtimeHome, 'reports', 'loop-handoffs', `${lineage}.md`);
  const identity = hash(JSON.stringify(state.snapshot));
  const boundary = { file, runId, stepId: state.step.stepId, identity };
  try {
    const previous = await readArtifact(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    const newNotes = [
      ...noteLines(notes?.decisions).map(note => `Decision — ${note}`),
      ...noteLines(notes?.rejectedApproaches).map(note => `Rejected — ${note}`),
    ];
    if (previous && previous.lineage !== lineage) return { boundary, handoff: deferred('handoff_foreign') };
    const oldNotes = previous?.markdown.split(noteEnd, 1)[0]?.split('\n').slice(3)
      .filter(line => line.startsWith('- Decision — ') || line.startsWith('- Rejected — ')) ?? [];
    const history = new Set(oldNotes);
    for (const note of newNotes.length ? list(newNotes, '').split('\n') : []) {
      history.delete(note);
      history.add(note);
    }
    const previousDeadEndBlock = previous?.markdown.includes('## Failed hypotheses / Dead-End Journal (advisory)')
      ? previous.markdown
          .split('## Failed hypotheses / Dead-End Journal (advisory)\n')[1]
          ?.split(deadEndEnd.trim(), 1)[0]
          ?.split('\n')
          .filter((line) => line.startsWith('- Dead-End — ')) ?? []
      : [];
    const deadEndHistory = new Set(previousDeadEndBlock);
    const newDeadEnds = Array.isArray(notes?.deadEnds)
      ? notes.deadEnds.filter((entry) => entry && entry.errorSignature && entry.summary).map(formatDeadEndLine)
      : [];
    for (const line of newDeadEnds.length ? list(newDeadEnds, '').split('\n') : []) {
      deadEndHistory.delete(line);
      deadEndHistory.add(line);
    }
    const trust = record(state.trustAuthority?.evidence);
    const evidence = [...records(trust.hard), ...records(trust.review)].map(item =>
      `${item.obligationId} · ${item.status} · ${item.commandRef ?? 'no command'} · ${item.evidenceDigest ?? item.receiptId ?? 'no receipt'} · ${record(item.freshness).status ?? 'freshness unavailable'}`);
    const completed = controlPlane.getRunSteps(runId).filter(step =>
      state.workAuthority.progress.completedWorkUnitIds.includes(step.stepId));
    const markdown = [
      '# Kernel loop handoff\n\n## Decision history (advisory)',
      [...history].join('\n') || '- No decisions recorded.',
      noteEnd.trim(),
      '## Failed hypotheses / Dead-End Journal (advisory)',
      [...deadEndHistory].join('\n') || '- No failed hypotheses recorded.',
      deadEndEnd.trim(),
      '## Task',
      list([state.run.objective], ''),
      list(state.run.acceptanceCriteria, 'No criteria recorded.'),
      ...([['Non-goals', state.run.taskContract?.nonGoals], ['Constraints', state.run.taskContract?.constraints]] as const)
        .filter(([, values]) => Array.isArray(values) && values.length)
        .map(([label, values]) => `### ${label}\n${list(values as unknown[], '')}`),
      '## Settled work',
      list(completed.map(step => `${step.stepId} · ${step.objective}`), ''),
      list(noteLines([summary]), 'No summary supplied for the latest work unit.'),
      `## Workspace at ${state.workspace.headCommitSha ?? 'unavailable HEAD'}`,
      list(state.workspace.changedPaths ?? [], 'Clean workspace.'),
      '## Kernel evidence',
      list(evidence, 'No evidence recorded.'),
      '## Remaining risks (advisory)',
      list(noteLines(notes?.remainingRisks), 'No risks reported.'),
      '## Next work',
      list([`${state.step.stepId} · ${state.step.objective}`], ''),
      '### Allowed paths',
      list(state.step.allowedPaths, 'Consult the Kernel work directive.'),
      `Remaining steps: ${state.workAuthority.progress.remainingWorkUnitIds.length}`,
      '',
    ].join('\n');
    const digest = hash(lineage + identity + markdown);
    await atomicWriteText(file, `<!-- Kernel loop handoff v1 ${lineage} ${identity} ${digest} -->\n${markdown}`);
    const saved = { ...boundary, digest };
    const context = handoffContext(markdown, { file, digest });
    return { boundary: saved, handoff: { ...saved, status: 'saved' as const }, context, markdown };
  } catch {
    return { boundary, handoff: deferred('handoff_save_failed') };
  }
}

export async function readLatestKernelLoopHandoff({
  controlPlane,
  runtimeHome,
  runId,
}: {
  controlPlane: ControlPlane;
  runtimeHome: string;
  runId: string;
}): Promise<{ file: string; digest: string; context: string; markdown: string } | null> {
  const run = await controlPlane.getRun(runId);
  if (!run?.projectId || !run.worktreeId) return null;
  const lineage = hash(JSON.stringify([runId, run.projectId, run.worktreeId]));
  const file = path.join(runtimeHome, 'reports', 'loop-handoffs', `${lineage}.md`);
  const artifact = await readArtifact(file).catch(() => null);
  if (!artifact || artifact.lineage !== lineage) return null;
  return {
    file,
    digest: artifact.digest,
    context: handoffContext(artifact.markdown, { file, digest: artifact.digest }),
    markdown: artifact.markdown,
  };
}

// The owning Host uses the same assembly for its first turn and its continuation.
export async function runKernelCodexLoopTurn({
  controlPlane, host, directive, context = '', fresh = false,
}: {
  controlPlane: ControlPlane; host: KernelCodexLoopHost; directive: RecordValue;
  context?: string; fresh?: boolean;
}) {
  const runId = String(directive.runId);
  const turn = host.prepareTurn(directive);
  const capabilities = { surface: 'codex', supportsPromptCache: true, supportsUsageTokens: true,
    supportsCacheReadTokens: true, supportsCacheWriteTokens: true };
  let decision;
  try {
    decision = createHostRoutingBridge({ controlPlane }).decideModelRoute(runId, { actionKind: 'implement' });
  } catch {
    // The owning Host has already selected the model. Telemetry cannot gate it.
  }
  const resolution = { surface: 'codex', model: turn.model, effort: turn.effort,
    modelClass: decision?.modelClass ?? 'value_coding', executionClass: decision?.executionClass ?? null,
    source: 'invocation-override' as const, enforcementIntent: 'advisory' as const };
  const acceptance = Array.isArray(directive.acceptancePlans)
    ? records(directive.acceptancePlans).map(plan => plan.statement)
    : Array.isArray(directive.acceptance) ? directive.acceptance : [];
  const envelope = buildTurnPromptEnvelope({
    modelInput: { ...directive, acceptance },
    decision: { runId, role: 'implementer', actionKind: 'implement' }, resolution,
    hostCapabilities: capabilities });
  const instructions = envelope.segments.filter(({ kind }) => kind === 'common-host-stable' || kind === 'provider-stable');
  const work = envelope.segments.filter(({ kind }) => kind === 'run-stable' || kind === 'volatile');
  const startedAt = new Date().toISOString();
  const { onUsage, ...input } = turn;
  const result = await host.transport.runTurn({
    ...input, cwd: controlPlane.projectRoot, writableWorker: null, executionOwner: null, onNativeExecution: null,
    developerInstructions: [...instructions.map(({ content }) => content), turn.developerInstructions].filter(Boolean).join('\n\n'),
    prompt: [...work.map(({ content }) => content), turn.prompt, context].filter(Boolean).join('\n\n'),
  }, fresh ? { freshForRun: runId } : undefined);

  if (result.usage) {
    try { onUsage?.({ ...result.usage }); } catch { /* Optional Host telemetry. */ }
  }
  if (!decision) return result;
  try {
    const receipt = buildUsageReceipt({
      decision: { ...decision }, capabilities, strategy: 'session', resolution, envelope,
      actorSessionId: result.threadId, startedAt, finishedAt: new Date().toISOString(),
      stepId: record(record(directive.action).step).stepId,
      dispatch: { ...result.usage, reasoningTokens: result.usage?.reasoningOutputTokens,
        resolvedModel: result.resolvedModel, resolvedEffort: result.resolvedEffort,
        resultStatus: result.turnStatus === 'unknown' ? 'abandoned' : result.turnStatus,
        dispatchMechanism: 'codex-app-server' },
    });
    await controlPlane.recordModelUsage(runId, receipt, { lateObservation: true });
  } catch {
    // A telemetry write cannot change the outcome of a dispatched Turn.
  }
  return result;
}

// Called by the owning Host after the active model turn and Report both settle.
// Never calls next or report, and starts only a read-only model turn.
export async function continueKernelCodexLoop({
  controlPlane, host, boundary, directive,
}: {
  controlPlane: ControlPlane; host: KernelCodexLoopHost; boundary: Boundary; directive: RecordValue;
}): Promise<LoopContinuation> {
  const { transport } = host;
  const { runId, stepId, file, digest, identity } = boundary;
  if (inFlight.has(identity)) return deferred('loop_continuation_active');
  inFlight.add(identity);
  try {
    const native = transport.observeTurn();
    if (native.connection !== 'connected' || native.turn !== 'idle' || !native.threadId) return deferred('host_turn_not_idle');
    if (native.contextRunId !== runId || native.contextWorkspace !== await realpath(controlPlane.projectRoot)) {
      return deferred('host_context_binding_mismatch');
    }
    const artifact = digest ? await readArtifact(file).catch(() => null) : null;
    const state = await observe(controlPlane, runId);
    if (!state || state.step.stepId !== stepId || hash(JSON.stringify(state.snapshot)) !== identity
      || directive.runId !== runId || record(record(directive.action).step).stepId !== stepId) {
      return deferred('loop_boundary_changed');
    }
    const revision = JSON.stringify([runId, stepId, state.run.planRevision, state.run.contractRevision, state.run.mutationRevision]);
    if (consumed.get(transport) === revision) return deferred('loop_continuation_already_dispatched');
    const resumed = transport.observeTurn();
    if (resumed.connection !== 'connected' || resumed.turn !== 'idle' || resumed.threadId !== native.threadId) {
      return deferred('host_context_unavailable');
    }
    const lineage = hash(JSON.stringify([runId, state.run.projectId, state.run.worktreeId]));
    const context = digest && artifact?.lineage === lineage && artifact.identity === identity && artifact.digest === digest
      ? handoffContext(artifact.markdown, { file, digest }) : '';
    consumed.set(transport, revision);
    const cleanup = deferred('context_cleanup_not_requested');
    const result = await runKernelCodexLoopTurn({
      controlPlane, host, directive, context, fresh: true,
    }).catch(() => null);
    return result?.turnStatus === 'completed'
      ? { status: 'continued' as const, cleanup, turn: result }
      : { status: 'failed' as const, reason: result ? 'host_turn_incomplete' : 'host_turn_unconfirmed',
          retryable: false as const, cleanup, turn: result };
  } catch {
    return deferred('loop_continuation_failed');
  } finally {
    inFlight.delete(identity);
  }
}
