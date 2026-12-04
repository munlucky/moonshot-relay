// Shared helpers for the unified Fresh-Session Host loop:
// - Model Capsule knowledge & work-context projection (via model-capsule-view)
// - Lightweight Git diff test-integrity warnings (.skip additions, assertion deletions)
// - Per-requirement <-> behavioral test <-> report.evidencePlans binding
// - Trust Authority requirement projection & readable checklist rendering

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { createKernelControlPlane } from './control-plane-runtime.js';
import { buildModelVisiblePromptView } from './model-capsule-view.js';
import { runGit } from '../../shared/git-safe.js';

type KernelControlPlane = Awaited<ReturnType<typeof createKernelControlPlane>>;
type UnknownRecord = Record<string, unknown>;

export interface TestIntegrityWarning {
  path: string;
  kind: 'skip-added' | 'assertions-removed';
  detail: string;
}

export interface TrustRequirementOutcome {
  id: string;
  statement: string;
  status: 'verified' | 'failed' | 'unverified' | 'waived';
  commandRef: string | null;
  evidenceDigest: string | null;
  observed: string | null;
  mutationRevision: number | null;
  waived: boolean;
}

export interface ReportEvidencePlanSubmission {
  acceptanceId: string;
  evidencePlan: {
    class: 'hard';
    method: string;
    commandRef: string;
  };
}

const asRecord = (value: unknown): UnknownRecord => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {}
);

const asRecords = (value: unknown): UnknownRecord[] => (
  Array.isArray(value) ? value.map(asRecord) : []
);

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.(?:test|spec)\.[^/]+$)|(?:^|\/)test\.[^/]+$/iu;
const SKIP_ADDITION_RE = /(?:\.(?:skip|todo)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\{\s*skip\s*:\s*true\b)/u;
const ASSERTION_CALL_RE = /(?:\bassert(?:\.[a-zA-Z0-9_]+)?\s*\(|\bexpect\s*\(|\bshould\.)/u;
const EXISTING_COMPAT_RE = /(?:기존\s*명령|기존\s*기능|호환|회귀|existing\s+command|compatib|regression|legacy|refactor|리팩토링)/iu;

export const inspectTestIntegrityDiff = ({
  projectRoot,
  changedPaths,
}: {
  projectRoot: string;
  changedPaths: readonly string[];
}): TestIntegrityWarning[] => {
  const testFiles = changedPaths.filter((relPath) => TEST_FILE_RE.test(relPath));
  if (testFiles.length === 0) return [];

  const warnings: TestIntegrityWarning[] = [];
  for (const relPath of testFiles) {
    // Only inspect tracked existing test files modified against HEAD (<5ms, 0 LLM calls).
    const tracked = runGit(projectRoot, ['ls-files', '--error-unmatch', '--', relPath]);
    if (tracked.error || tracked.status !== 0) continue;
    const diff = runGit(projectRoot, ['diff', '-U0', 'HEAD', '--', relPath]);
    if (diff.error || diff.status !== 0 || !diff.stdout) continue;

    let addedSkips = 0;
    let addedAssertions = 0;
    let removedAssertions = 0;
    for (const line of String(diff.stdout).split(/\r?\n/u)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) {
        if (SKIP_ADDITION_RE.test(line)) addedSkips += 1;
        if (ASSERTION_CALL_RE.test(line)) addedAssertions += 1;
      } else if (line.startsWith('-')) {
        if (ASSERTION_CALL_RE.test(line)) removedAssertions += 1;
      }
    }
    if (addedSkips > 0) {
      warnings.push({
        path: relPath,
        kind: 'skip-added',
        detail: `Added ${addedSkips} skipped test marker(s) in existing test file ${relPath}.`,
      });
    }
    if (removedAssertions > addedAssertions) {
      warnings.push({
        path: relPath,
        kind: 'assertions-removed',
        detail: `Removed ${removedAssertions - addedAssertions} net assertion(s) in existing test file ${relPath}.`,
      });
    }
  }
  return warnings;
};

const pickPreferredTestCommand = (
  commands: ReadonlyArray<{ commandRef?: string; commandClass?: string; command?: string }>,
  preferredClasses: readonly string[],
): string | null => {
  for (const cls of preferredClasses) {
    const found = commands.find((entry) => entry.commandClass === cls && typeof entry.commandRef === 'string' && entry.commandRef);
    if (found?.commandRef) return found.commandRef;
  }
  const anyTest = commands.find((entry) => (
    typeof entry.commandRef === 'string'
    && entry.commandRef
    && /test|e2e|spec/iu.test(`${entry.commandClass || ''} ${entry.commandRef} ${entry.command || ''}`)
  ));
  return anyTest?.commandRef || null;
};

const readTestFileHasRealAssertions = async (projectRoot: string, relPath: string): Promise<boolean> => {
  try {
    const content = await readFile(path.join(projectRoot, relPath), 'utf8');
    if (!content.trim()) return false;
    return ASSERTION_CALL_RE.test(content) || /\bprocess\.exit\s*\(\s*1\s*\)/u.test(content);
  } catch {
    return false;
  }
};

interface ParsedAcceptanceMapping {
  acceptanceId: string;
  clause: string;
  mentionedCommandRefs: string[];
  mentionedTestFiles: string[];
}

// Parse explicit per-requirement test relations stated by the model in its
// summary, e.g.:
//   "AC-1: test.cjs (test) verifies cross-process persistence; AC-2: test.cjs (test) verifies --version"
//   "[AC-1] -> command=test via tests/config.test.js"
// Never infers acceptance coverage from generic prose words like "CLI" or "테스트".
const parseExplicitRequirementTestMappings = ({
  workerSummary,
  knownAcceptanceIds,
  discoveredCommandRefs,
}: {
  workerSummary: string;
  knownAcceptanceIds: ReadonlySet<string>;
  discoveredCommandRefs: readonly string[];
}): Map<string, ParsedAcceptanceMapping> => {
  const result = new Map<string, ParsedAcceptanceMapping>();
  if (!workerSummary.trim() || knownAcceptanceIds.size === 0) return result;

  // Split summary into AC-anchored segments so each requirement's relation is
  // evaluated strictly on its own clause, never bleeding across requirements.
  const acTokenRe = /\[?(AC-\d+)\]?\s*(?::|->|=>|—|-)\s*/giu;
  const matches: Array<{ id: string; start: number; contentStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = acTokenRe.exec(workerSummary)) !== null) {
    const id = match[1]!.toUpperCase();
    if (!knownAcceptanceIds.has(id)) continue;
    matches.push({ id, start: match.index, contentStart: match.index + match[0].length });
  }
  if (matches.length === 0) return result;

  const fileTokenRe = /\b([a-zA-Z0-9_./-]+\.(?:[cm]?js|[cm]?ts|py|go|rs|rb|sh))\b/gu;
  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index]!;
    const end = index + 1 < matches.length ? matches[index + 1]!.start : workerSummary.length;
    const rawClause = workerSummary.slice(current.contentStart, end).split(/[;\n]/u)[0]?.trim() || '';
    if (!rawClause) continue;

    const mentionedCommandRefs = discoveredCommandRefs.filter((ref) => {
      const escaped = ref.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      return new RegExp(`(?:^|[^a-zA-Z0-9_-])${escaped}(?:$|[^a-zA-Z0-9_-])`, 'u').test(rawClause);
    });
    const mentionedTestFiles: string[] = [];
    let fileMatch: RegExpExecArray | null;
    fileTokenRe.lastIndex = 0;
    while ((fileMatch = fileTokenRe.exec(rawClause)) !== null) {
      const candidate = fileMatch[1]!;
      if (TEST_FILE_RE.test(candidate)) mentionedTestFiles.push(candidate);
    }

    result.set(current.id, {
      acceptanceId: current.id,
      clause: rawClause,
      mentionedCommandRefs: [...new Set(mentionedCommandRefs)],
      mentionedTestFiles: [...new Set(mentionedTestFiles)],
    });
  }

  return result;
};

export const resolveReportEvidencePlans = async ({
  controlPlane,
  runId,
  projectRoot,
  changedPaths,
  workerSummary,
}: {
  controlPlane: KernelControlPlane;
  runId: string;
  projectRoot: string;
  changedPaths: readonly string[];
  workerSummary: string;
}): Promise<ReportEvidencePlanSubmission[]> => {
  const run = await controlPlane.getRun(runId);
  const contract = asRecord(run?.taskContract);
  const acceptanceItems = asRecords(contract.acceptance);
  if (acceptanceItems.length === 0) return [];

  const commands = controlPlane.discoverProjectCommands();
  if (commands.length === 0) return [];

  const discoveredCommandRefs = commands
    .map((entry) => (typeof entry.commandRef === 'string' ? entry.commandRef : ''))
    .filter(Boolean);
  const existingTestCommand = pickPreferredTestCommand(commands, ['unit-test', 'integration-test', 'e2e']);
  const behavioralTestCommand = pickPreferredTestCommand(commands, ['e2e', 'integration-test', 'unit-test']);
  if (!existingTestCommand && !behavioralTestCommand) return [];

  const knownAcceptanceIds = new Set(
    acceptanceItems
      .map((item) => (typeof item.id === 'string' ? item.id.toUpperCase() : ''))
      .filter(Boolean),
  );
  const explicitMappings = parseExplicitRequirementTestMappings({
    workerSummary,
    knownAcceptanceIds,
    discoveredCommandRefs,
  });

  // Pre-verify any test files referenced in mappings or changed in workspace.
  const candidateTestFiles = new Set<string>([
    ...changedPaths.filter((relPath) => TEST_FILE_RE.test(relPath)),
    ...[...explicitMappings.values()].flatMap((m) => m.mentionedTestFiles),
  ]);
  const verifiedTestFiles = new Set<string>();
  for (const relPath of candidateTestFiles) {
    if (await readTestFileHasRealAssertions(projectRoot, relPath)) {
      verifiedTestFiles.add(relPath);
    }
  }

  const commandForTestFile = (testFile: string): string | null => {
    const base = path.basename(testFile);
    const exact = commands.find((entry) => (
      typeof entry.commandRef === 'string'
      && typeof entry.command === 'string'
      && (entry.command.includes(testFile) || entry.command.includes(base))
    ));
    return exact?.commandRef || behavioralTestCommand || existingTestCommand;
  };

  const plans: ReportEvidencePlanSubmission[] = [];
  for (const item of acceptanceItems) {
    const id = typeof item.id === 'string' ? item.id : '';
    const statement = typeof item.statement === 'string' ? item.statement : '';
    if (!id || !statement) continue;

    // Preserve any acceptance criterion that already has an explicit commandRef bound.
    const existingPlan = asRecord(item.evidencePlan);
    const existingRefs = Array.isArray(existingPlan.commandRefs) ? existingPlan.commandRefs : [];
    if (existingRefs.length > 0) continue;

    // 1. Model-explained per-requirement test relation verified against actual test file & command catalog.
    const mapping = explicitMappings.get(id.toUpperCase());
    if (mapping) {
      const verifiedFile = mapping.mentionedTestFiles.find((file) => verifiedTestFiles.has(file)) || null;
      if (mapping.mentionedTestFiles.length > 0 && !verifiedFile) {
        // Model referenced a test file that does not exist or has no real assertions; refuse binding.
        continue;
      }
      const explicitRef = mapping.mentionedCommandRefs[0] || (verifiedFile ? commandForTestFile(verifiedFile) : null);
      if (explicitRef) {
        plans.push({
          acceptanceId: id,
          evidencePlan: {
            class: 'hard',
            method: 'test',
            commandRef: explicitRef,
          },
        });
        continue;
      }
    }

    // 2. Existing-test reuse ONLY for requirements that explicitly ask for
    // legacy/existing-command compatibility or regression protection.
    if (EXISTING_COMPAT_RE.test(statement) && existingTestCommand) {
      plans.push({
        acceptanceId: id,
        evidencePlan: {
          class: 'hard',
          method: 'test',
          commandRef: existingTestCommand,
        },
      });
    }
    // 3. Otherwise do NOT bind an arbitrary command from generic keywords.
  }
  return plans;
};

export const projectTrustAuthorityRequirements = async (
  controlPlane: KernelControlPlane,
  runId: string,
): Promise<{
  requirements: TrustRequirementOutcome[];
  completionQuality: string | null;
  mutationRevision: number;
  checklistText: string;
}> => {
  const snapshot = asRecord(await controlPlane.status(runId));
  const run = asRecord(snapshot.run);
  const contract = asRecord(run.taskContract);
  const acceptanceItems = asRecords(contract.acceptance);
  const trust = asRecord(snapshot.trustAuthority);
  const trustRun = asRecord(trust.run);
  const mutationRevision = Number(trustRun.mutationRevision ?? run.mutationRevision ?? 0);
  const evidence = asRecord(trust.evidence);
  const hardEvidence = asRecords(evidence.hard);
  const reviewEvidence = asRecords(evidence.review);
  const trustRequirements = asRecords(trust.requirements);
  const storeWaivers = typeof controlPlane.stateStore?.getWaivers === 'function'
    ? asRecords(controlPlane.stateStore.getWaivers(runId))
    : [];
  const waivers = storeWaivers.length > 0 ? storeWaivers : asRecords(snapshot.waivers);
  const approvedWaiverByObligation = new Map<string, UnknownRecord>();
  for (const waiver of waivers) {
    if (waiver.approvalReceipt && typeof waiver.obligationId === 'string') {
      approvedWaiverByObligation.set(waiver.obligationId, waiver);
    }
  }

  const decision = asRecord(trust.decision);
  const completionView = asRecord(decision.completion);
  const completionQuality = typeof completionView.completionQuality === 'string'
    ? completionView.completionQuality
    : (decision.accepted === true ? (approvedWaiverByObligation.size > 0 ? 'degraded' : 'clean') : null);

  const requirements: TrustRequirementOutcome[] = acceptanceItems.map((item, index) => {
    const id = typeof item.id === 'string' && item.id ? item.id : `AC-${index + 1}`;
    const statement = typeof item.statement === 'string' ? item.statement : String(item.acceptance || '');

    const boundObligations = trustRequirements.filter((req) => (
      Array.isArray(req.acceptanceIds) && req.acceptanceIds.map(String).includes(id)
    ));
    const boundObligationIds = new Set(boundObligations.map((req) => String(req.obligationId)));

    const boundHard = hardEvidence.filter((ev) => (
      (Array.isArray(ev.acceptanceCoverage) && ev.acceptanceCoverage.map(String).includes(id))
      || boundObligationIds.has(String(ev.obligationId))
    ));
    const boundReview = reviewEvidence.filter((ev) => (
      (Array.isArray(ev.acceptanceCoverage) && ev.acceptanceCoverage.map(String).includes(id))
      || boundObligationIds.has(String(ev.obligationId))
    ));

    const waivedObligations = boundObligations.filter((req) => approvedWaiverByObligation.has(String(req.obligationId)));
    const allObligationsWaivedOrSatisfied = boundObligations.length > 0
      && boundObligations.every((req) => req.satisfied === true || approvedWaiverByObligation.has(String(req.obligationId)));

    const anyFailedHard = boundHard.find((ev) => ev.status === 'failed');
    const anyFailedReview = boundReview.find((ev) => ev.verdict === 'fail');
    const freshPassHard = boundHard.find((ev) => ev.status === 'passed' && asRecord(ev.freshness).status === 'fresh');
    const usablePassReview = boundReview.find((ev) => ev.verdict === 'pass' && ev.usable === true);

    if (waivedObligations.length > 0 && allObligationsWaivedOrSatisfied) {
      const waiver = approvedWaiverByObligation.get(String(waivedObligations[0]!.obligationId));
      return {
        id,
        statement,
        status: 'waived',
        commandRef: typeof freshPassHard?.commandRef === 'string' ? freshPassHard.commandRef : null,
        evidenceDigest: typeof waiver?.approvalReceipt === 'string' ? waiver.approvalReceipt : null,
        observed: typeof waiver?.reason === 'string' ? `waived: ${waiver.reason}` : 'waived',
        mutationRevision,
        waived: true,
      };
    }

    if (anyFailedHard) {
      return {
        id,
        statement,
        status: 'failed',
        commandRef: typeof anyFailedHard.commandRef === 'string' ? anyFailedHard.commandRef : null,
        evidenceDigest: typeof anyFailedHard.evidenceDigest === 'string' ? anyFailedHard.evidenceDigest : null,
        observed: 'failed',
        mutationRevision: typeof anyFailedHard.mutationRevision === 'number' ? anyFailedHard.mutationRevision : mutationRevision,
        waived: false,
      };
    }

    if (anyFailedReview) {
      return {
        id,
        statement,
        status: 'failed',
        commandRef: null,
        evidenceDigest: typeof anyFailedReview.receiptId === 'string' ? anyFailedReview.receiptId : null,
        observed: 'review-failed',
        mutationRevision: typeof anyFailedReview.mutationRevision === 'number' ? anyFailedReview.mutationRevision : mutationRevision,
        waived: false,
      };
    }

    const allSatisfied = boundObligations.length > 0
      ? boundObligations.every((req) => req.satisfied === true)
      : Boolean(freshPassHard);

    if (allSatisfied && (freshPassHard || usablePassReview)) {
      return {
        id,
        statement,
        status: 'verified',
        commandRef: typeof freshPassHard?.commandRef === 'string' ? freshPassHard.commandRef : null,
        evidenceDigest: typeof freshPassHard?.evidenceDigest === 'string'
          ? freshPassHard.evidenceDigest
          : (typeof usablePassReview?.receiptId === 'string' ? usablePassReview.receiptId : null),
        observed: freshPassHard ? 'passed' : 'review-passed',
        mutationRevision: typeof freshPassHard?.mutationRevision === 'number' ? freshPassHard.mutationRevision : mutationRevision,
        waived: false,
      };
    }

    return {
      id,
      statement,
      status: 'unverified',
      commandRef: typeof boundHard[0]?.commandRef === 'string' ? String(boundHard[0].commandRef) : null,
      evidenceDigest: null,
      observed: 'unverified',
      mutationRevision,
      waived: false,
    };
  });

  const checklistText = formatRequirementChecklist(requirements, { completionQuality, mutationRevision });
  return { requirements, completionQuality, mutationRevision, checklistText };
};

export const formatRequirementChecklist = (
  requirements: readonly TrustRequirementOutcome[],
  {
    completionQuality = null,
    mutationRevision = 0,
  }: {
    completionQuality?: string | null;
    mutationRevision?: number;
  } = {},
): string => {
  const iconFor = (status: TrustRequirementOutcome['status']): string => (
    status === 'verified' ? '[PASS]'
      : status === 'waived' ? '[WAIVED]'
        : status === 'failed' ? '[FAIL]'
          : '[PENDING]'
  );
  const header = `Requirements (rev=${mutationRevision}${completionQuality ? `, quality=${completionQuality}` : ''}):`;
  const lines = requirements.map((req) => {
    const details = [
      req.commandRef ? `cmd=${req.commandRef}` : null,
      req.observed ? `observed=${req.observed}` : null,
      req.evidenceDigest ? `digest=${req.evidenceDigest.slice(0, 18)}` : null,
    ].filter(Boolean).join(' · ');
    return `- ${iconFor(req.status)} [${req.id}] ${req.statement}${details ? ` (${details})` : ''}`;
  });
  return [header, ...lines].join('\n');
};

const formatKnowledgeEntry = (entry: unknown): string => {
  if (typeof entry === 'string') return entry.trim();
  const rec = asRecord(entry);
  if (typeof rec.statement === 'string' && rec.statement.trim()) {
    const prefix = [rec.type, rec.id || rec.recordId].filter((v) => typeof v === 'string' && v).join(':');
    return prefix ? `[${prefix}] ${rec.statement.trim()}` : rec.statement.trim();
  }
  if (typeof rec.summary === 'string' && rec.summary.trim()) {
    const prefix = [rec.type, rec.id || rec.recordId].filter((v) => typeof v === 'string' && v).join(':');
    return prefix ? `[${prefix}] ${rec.summary.trim()}` : rec.summary.trim();
  }
  if (typeof rec.from === 'string' && typeof rec.relation === 'string' && typeof rec.to === 'string') {
    return `${rec.from} --${rec.relation}--> ${rec.to}`;
  }
  return '';
};

const extractKnowledgeLines = (value: unknown): string[] => {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map(formatKnowledgeEntry).filter(Boolean);
  }
  const single = formatKnowledgeEntry(value);
  return single ? [single] : [];
};

export const buildFreshSessionRepositoryContext = async ({
  controlPlane,
  runId,
  directive,
}: {
  controlPlane: KernelControlPlane;
  runId: string;
  directive: UnknownRecord;
}): Promise<string> => {
  const lines: string[] = [];

  // Enrich modelInput with durable stage knowledge when the directive itself
  // does not already carry knowledge records.
  let enrichedInput: UnknownRecord = { ...directive };
  const hasInlineKnowledge = Boolean(
    directive.knowledge
    || asRecord(asRecord(directive.executionCapsule).repositoryContext).knowledgeRecords,
  );
  if (!hasInlineKnowledge && typeof controlPlane.buildStageContext === 'function') {
    try {
      const stageCtx = asRecord(await controlPlane.buildStageContext(runId, { stage: 'EXECUTE' }));
      const stageKnowledge = stageCtx.knowledge || stageCtx.records || stageCtx.knowledgeRecords || null;
      if (stageKnowledge) {
        enrichedInput = { ...enrichedInput, knowledge: stageKnowledge };
      }
    } catch {
      // Stage knowledge lookup is advisory; never block execution.
    }
  }

  try {
    // Project through the canonical `model-capsule-view` schema and read its
    // actual returned fields (`relevantProjectKnowledge`, `currentWork.taskKnowledge`, etc.).
    const promptView = buildModelVisiblePromptView({ modelInput: enrichedInput });
    const stableKnowledgeLines = extractKnowledgeLines(promptView.relevantProjectKnowledge);
    const currentWork = asRecord(promptView.currentWork);
    const taskKnowledgeLines = extractKnowledgeLines(currentWork.taskKnowledge);
    const allKnowledge = [...new Set([...stableKnowledgeLines, ...taskKnowledgeLines])];
    if (allKnowledge.length > 0) {
      lines.push('Relevant project knowledge:');
      for (const item of allKnowledge.slice(0, 12)) {
        lines.push(`- ${item}`);
      }
    }
    const allowedPaths = Array.isArray(currentWork.allowedPaths)
      ? currentWork.allowedPaths.map(String).filter(Boolean)
      : [];
    if (allowedPaths.length > 0) {
      lines.push(`Allowed paths: ${allowedPaths.join(', ')}`);
    }
    const forbiddenPaths = Array.isArray(currentWork.forbiddenPaths)
      ? currentWork.forbiddenPaths.map(String).filter(Boolean)
      : [];
    if (forbiddenPaths.length > 0) {
      lines.push(`Forbidden paths: ${forbiddenPaths.join(', ')}`);
    }
  } catch {
    // Model capsule projection is advisory context; never block execution.
  }

  try {
    const discovered = controlPlane.discoverProjectCommands();
    if (discovered.length > 0) {
      lines.push(`Project commands: ${discovered.slice(0, 12).map((c) => c.commandRef).filter(Boolean).join(', ')}`);
    }
  } catch {
    // Ignore command discovery errors during prompt projection.
  }

  return lines.join('\n');
};
