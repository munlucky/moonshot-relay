// Deterministic plan/prompt/doc intake for `kernel next --plan|--prompt|--doc`.
// Preserves user requirements verbatim (including mixed prose + list inputs)
// without extra LLM planning calls or upfront file-path guessing. Recognizes
// explicit sequential steps or parallel tracks only when declared, registers
// explicit steps into taskContract.steps for Kernel `planRunSteps`, detects
// high-risk ambiguities, and builds byte-stable static prefixes with isolated
// dynamic tails for fresh-session execution.

import type { LoopDeadEndEntry } from './loop-handoff.js';

export interface PlanStepUnit {
  id: string;
  title: string;
  mode: 'sequential' | 'parallel';
  allowedPaths?: string[];
}

export interface PlanDeclaredStep {
  stepId: string;
  objective: string;
  dependsOn: string[];
  allowedPaths?: string[];
  expectedOutputs?: string[];
}

export interface PlanAmbiguity {
  id: string;
  question: string;
  reason: string;
  defaultAssumption: string;
}

export interface PlanTaskContractInput extends Record<string, unknown> {
  objective: string;
  acceptance: string[];
  constraints?: string[];
  nonGoals?: string[];
  steps?: PlanDeclaredStep[];
  taskClass: string;
  behaviorChanging: boolean;
}

export interface PlanIntakeOptions {
  assumeDefaults?: boolean;
  sourceKind?: 'plan' | 'prompt' | 'doc';
}

export interface PlanIntakeResult {
  objective: string;
  acceptance: string[];
  constraints: string[];
  nonGoals: string[];
  assumptions: string[];
  ambiguities: PlanAmbiguity[];
  executionMode: 'single' | 'sequential' | 'parallel';
  units: PlanStepUnit[];
  rawPlan: string;
  sourceKind: 'plan' | 'prompt' | 'doc';
  taskContract: PlanTaskContractInput;
}

export interface PlanFixContext {
  attemptNumber: number;
  unmetRequirements: Array<{
    id: string;
    statement: string;
    expected?: string | null;
    observed?: string | null;
  }>;
  failureSummary: string;
  verificationOutputs: Array<{
    obligationId: string;
    commandRef?: string | null;
    exitCode?: number | null;
    errorSummary?: string | null;
    outputExcerpt?: string | null;
  }>;
}

export interface PlanParallelWorkerSummary {
  trackId: string;
  title: string;
  summary: string;
  changedPaths: string[];
}

export interface PlanIntegrationFixContext {
  conflictKind: 'git-conflict' | 'integration-test-failed';
  workerSummaries: PlanParallelWorkerSummary[];
  conflictFiles: string[];
  conflictExcerpt: string;
  verificationFailure: string | null;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/u;
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+(.+?)\s*$/u;
const ACCEPTANCE_HEADING_RE = /^(?:acceptance(?:\s+criteria)?|requirements?|인수\s*조건|요구\s*사항|완료\s*조건|확인\s*기준)/iu;
const CONSTRAINT_HEADING_RE = /^(?:constraints?|environment|verification\s+environment|제약(?:\s*사항)?|검증\s*환경|주의\s*사항)/iu;
const NON_GOAL_HEADING_RE = /^(?:non[- ]?goals?|out\s+of\s+scope|제외(?:\s*범위)?|비목표)/iu;
const SEQUENTIAL_HEADING_RE = /^(?:steps?|phases?|work\s+steps?|작업\s*순서|순차(?:\s*작업|\s*단계)?|단계(?:\s*목록)?)/iu;
const PARALLEL_HEADING_RE = /^(?:parallel(?:\s+tracks?|\s+tasks?|\s+work)?|병렬(?:\s*작업|\s*트랙)?)/iu;
const AMBIGUITY_HEADING_RE = /^(?:open\s+questions?|ambiguities?|decisions?\s+needed|tbd|미결\s*사항|결정\s*필요|확인\s*필요)/iu;

const EXPLICIT_TRACK_PATHS_RE = /\[paths:\s*([^\]]+)\]/iu;
const HIGH_RISK_AMBIGUITY_MARKER_RE = /(?:\bTBD\b|\bTODO\s*\(\s*decision\s*\)|\bDECISION\s+REQUIRED\b|미정|결정\s*필요|선택\s*필요|확정\s*필요)/iu;
const HIGH_RISK_DOMAIN_RE = /(?:삭제|제거|초기화|마이그레이션|덮어쓰기|호환\s*파괴|인증|권한|결제|스키마|데이터\s*손실|delete|drop|truncate|migration|breaking|overwrite|auth|security|schema|irreversible)/iu;

const stripBom = (text: string): string => text.replace(/^\uFEFF/u, '');

const cleanLine = (line: string): string => line.trim().replace(/\s+/gu, ' ');

const splitSentences = (text: string): string[] => {
  const normalized = text
    .replace(/\r\n/gu, '\n')
    .split(/\n+/u)
    .map((paragraph) => cleanLine(paragraph))
    .filter(Boolean);
  const sentences: string[] = [];
  for (const paragraph of normalized) {
    const parts = paragraph
      .split(/(?<=[.!?])\s+/u)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      sentences.push(part);
    }
  }
  return [...new Set(sentences)];
};

const uniqueNonEmpty = (items: readonly string[]): string[] => [
  ...new Set(items.map(cleanLine).filter(Boolean)),
];

const parseExplicitUnitPaths = (rawTitle: string): { title: string; allowedPaths?: string[] } => {
  const match = EXPLICIT_TRACK_PATHS_RE.exec(rawTitle);
  if (!match) return { title: cleanLine(rawTitle) };
  const paths = match[1]!
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const title = cleanLine(rawTitle.replace(EXPLICIT_TRACK_PATHS_RE, ''));
  return paths.length > 0 ? { title, allowedPaths: paths } : { title };
};

const detectHighRiskAmbiguities = ({
  ambiguityLines,
  bodyLines,
}: {
  ambiguityLines: readonly string[];
  bodyLines: readonly string[];
}): PlanAmbiguity[] => {
  const detected: PlanAmbiguity[] = [];
  const seen = new Set<string>();
  const push = (question: string, reason: string) => {
    const cleaned = cleanLine(question);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    detected.push({
      id: `AMB-${detected.length + 1}`,
      question: cleaned,
      reason,
      defaultAssumption: `[Assumption] Proceed with the safest non-destructive default for: ${cleaned}`,
    });
  };

  for (const line of ambiguityLines) {
    push(line, 'explicit-open-question-section');
  }
  for (const line of bodyLines) {
    if (HIGH_RISK_AMBIGUITY_MARKER_RE.test(line)) {
      push(line, 'unresolved-decision-marker');
      continue;
    }
    if (line.endsWith('?') && HIGH_RISK_DOMAIN_RE.test(line)) {
      push(line, 'high-risk-unresolved-question');
    }
  }
  return detected;
};

export const parsePlanToTaskContract = (
  planText: string,
  options: PlanIntakeOptions = {},
): PlanIntakeResult => {
  const rawPlan = stripBom(String(planText || '')).replace(/\r\n/gu, '\n').trim();
  if (!rawPlan) {
    throw Object.assign(new Error('Plan input is empty'), {
      code: 'plan_input_empty',
    });
  }

  const sourceKind = options.sourceKind ?? 'plan';
  const assumeDefaults = options.assumeDefaults === true;
  const lines = rawPlan.split('\n');
  let titleObjective: string | null = null;
  let currentSection: 'body' | 'acceptance' | 'constraints' | 'nonGoals' | 'sequential' | 'parallel' | 'ambiguities' = 'body';
  const sectionAcceptance: string[] = [];
  const bodyBullets: string[] = [];
  const bodyProse: string[] = [];
  const constraints: string[] = [];
  const nonGoals: string[] = [];
  const sequentialTitles: string[] = [];
  const parallelTitles: string[] = [];
  const ambiguityLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length;
      const headingText = cleanLine(heading[2]!);
      if (level === 1 && !titleObjective) {
        titleObjective = headingText;
        currentSection = 'body';
      } else if (ACCEPTANCE_HEADING_RE.test(headingText)) {
        currentSection = 'acceptance';
      } else if (CONSTRAINT_HEADING_RE.test(headingText)) {
        currentSection = 'constraints';
      } else if (NON_GOAL_HEADING_RE.test(headingText)) {
        currentSection = 'nonGoals';
      } else if (PARALLEL_HEADING_RE.test(headingText)) {
        currentSection = 'parallel';
      } else if (SEQUENTIAL_HEADING_RE.test(headingText)) {
        currentSection = 'sequential';
      } else if (AMBIGUITY_HEADING_RE.test(headingText)) {
        currentSection = 'ambiguities';
      } else {
        currentSection = 'body';
      }
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(trimmed);
    if (listMatch) {
      const item = cleanLine(listMatch[1]!);
      if (!item) continue;
      if (currentSection === 'acceptance') sectionAcceptance.push(item);
      else if (currentSection === 'constraints') constraints.push(item);
      else if (currentSection === 'nonGoals') nonGoals.push(item);
      else if (currentSection === 'sequential') sequentialTitles.push(item);
      else if (currentSection === 'parallel') parallelTitles.push(item);
      else if (currentSection === 'ambiguities') ambiguityLines.push(item);
      else bodyBullets.push(item);
      continue;
    }

    if (currentSection === 'acceptance') {
      sectionAcceptance.push(...splitSentences(trimmed));
    } else if (currentSection === 'constraints') {
      constraints.push(cleanLine(trimmed));
    } else if (currentSection === 'nonGoals') {
      nonGoals.push(cleanLine(trimmed));
    } else if (currentSection === 'sequential') {
      sequentialTitles.push(cleanLine(trimmed));
    } else if (currentSection === 'parallel') {
      parallelTitles.push(cleanLine(trimmed));
    } else if (currentSection === 'ambiguities') {
      ambiguityLines.push(cleanLine(trimmed));
    } else {
      bodyProse.push(trimmed);
    }
  }

  const normalizedSequential = uniqueNonEmpty(sequentialTitles);
  const normalizedParallel = uniqueNonEmpty(parallelTitles);
  const executionMode: PlanIntakeResult['executionMode'] = normalizedParallel.length >= 2
    ? 'parallel'
    : normalizedSequential.length >= 2
      ? 'sequential'
      : 'single';
  const units: PlanStepUnit[] = executionMode === 'parallel'
    ? normalizedParallel.map((rawTitle, index) => {
        const parsed = parseExplicitUnitPaths(rawTitle);
        return {
          id: `parallel-${index + 1}`,
          title: parsed.title,
          mode: 'parallel',
          ...(parsed.allowedPaths ? { allowedPaths: parsed.allowedPaths } : {}),
        };
      })
    : executionMode === 'sequential'
      ? normalizedSequential.map((rawTitle, index) => {
          const parsed = parseExplicitUnitPaths(rawTitle);
          return {
            id: `seq-${index + 1}`,
            title: parsed.title,
            mode: 'sequential',
            ...(parsed.allowedPaths ? { allowedPaths: parsed.allowedPaths } : {}),
          };
        })
      : [];

  const bodyProseSentences = bodyProse.length > 0 ? splitSentences(bodyProse.join('\n')) : [];
  const objective = titleObjective || cleanLine(bodyProse[0] || rawPlan);

  // Preserve ALL user requirements across mixed prose, bullets, and explicit
  // acceptance sections so prose requirements are never dropped when lists exist.
  const combinedRequirements = uniqueNonEmpty([
    ...bodyProseSentences,
    ...bodyBullets,
    ...sectionAcceptance,
  ]);
  const acceptance = combinedRequirements.length > 0
    ? combinedRequirements
    : units.length > 0
      ? uniqueNonEmpty(units.map((unit) => unit.title))
      : uniqueNonEmpty(splitSentences(rawPlan));

  const detectedAmbiguities = detectHighRiskAmbiguities({
    ambiguityLines,
    bodyLines: [...bodyProseSentences, ...bodyBullets, ...sectionAcceptance],
  });
  const assumptions = assumeDefaults
    ? detectedAmbiguities.map((entry) => entry.defaultAssumption)
    : [];
  const activeAmbiguities = assumeDefaults ? [] : detectedAmbiguities;

  const normalizedConstraints = uniqueNonEmpty([...constraints, ...assumptions]);
  const normalizedNonGoals = uniqueNonEmpty(nonGoals);

  // Register explicit sequential and parallel steps directly in taskContract.steps
  // so Kernel `planRunSteps` and `getExecutableSteps` own durable Step Ledger
  // progression and parallel admission instead of Host memory.
  const declaredSteps: PlanDeclaredStep[] = executionMode === 'sequential'
    ? units.map((unit, index) => ({
        stepId: unit.id,
        objective: unit.title,
        dependsOn: index === 0 ? [] : [units[index - 1]!.id],
        ...(unit.allowedPaths ? { allowedPaths: unit.allowedPaths } : {}),
      }))
    : executionMode === 'parallel'
      ? units.map((unit) => ({
          stepId: unit.id,
          objective: unit.title,
          dependsOn: [],
          ...(unit.allowedPaths ? { allowedPaths: unit.allowedPaths, expectedOutputs: unit.allowedPaths } : {}),
        }))
      : [];

  const hasProvisionalSteps = declaredSteps.length > 0
    && declaredSteps.some((step) => !step.allowedPaths || step.allowedPaths.length === 0);

  const taskContract: PlanTaskContractInput = {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    ...(normalizedConstraints.length > 0 ? { constraints: normalizedConstraints } : {}),
    ...(normalizedNonGoals.length > 0 ? { nonGoals: normalizedNonGoals } : {}),
    ...(declaredSteps.length > 0 ? { steps: declaredSteps } : {}),
    ...(hasProvisionalSteps ? { flags: { provisionalStepScope: true } } : {}),
    taskClass: 'feature',
    behaviorChanging: true,
  };

  return {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    constraints: normalizedConstraints,
    nonGoals: normalizedNonGoals,
    assumptions,
    ambiguities: activeAmbiguities,
    executionMode,
    units,
    rawPlan,
    sourceKind,
    taskContract,
  };
};

export const buildPlanDeveloperInstructions = (): string => [
  'You are the product developer working directly inside this repository.',
  'Read the codebase, implement the requested plan, and verify real user behavior with the project commands or tests.',
  'When writing new behavioral tests, assert through the real CLI/entrypoint and real storage or process-restart boundaries; do not mock away core storage or process boundaries.',
  'Do not add .skip or delete existing assertions in existing test files.',
  'Do not invoke any Moonshot Relay or Kernel CLI/MCP commands, do not search Kernel source files, and do not write contract or report JSON files.',
  'In your summary, explicitly map each acceptance criterion to the test file and project command that proves it (e.g. "AC-1: test.cjs (test) verifies restart persistence; AC-2: test.cjs (test) verifies legacy command").',
  'When finished with this turn (or if blocked / needing a user decision), respond with the required 3-field JSON object: status ("turn_done", "blocked", or "needs_input"), summary, and blocker (null when status is "turn_done").',
].join('\n');

export const buildPlanStaticPrefix = ({
  planText,
  acceptance,
  constraints,
  nonGoals,
  repositoryContext = '',
}: {
  planText: string;
  acceptance: readonly string[];
  constraints?: readonly string[];
  nonGoals?: readonly string[];
  repositoryContext?: string;
}): string => {
  const sections = [
    '# Task Plan',
    planText.trim(),
  ];
  if (acceptance.length > 0) {
    sections.push(
      '',
      '## Required User Behaviors',
      ...acceptance.map((item, index) => `${index + 1}. ${item}`),
    );
  }
  if (constraints && constraints.length > 0) {
    sections.push(
      '',
      '## Constraints',
      ...constraints.map((item) => `- ${item}`),
    );
  }
  if (nonGoals && nonGoals.length > 0) {
    sections.push(
      '',
      '## Non-Goals',
      ...nonGoals.map((item) => `- ${item}`),
    );
  }
  if (repositoryContext.trim()) {
    sections.push(
      '',
      '## Repository Context & Project Knowledge',
      repositoryContext.trim(),
    );
  }
  sections.push(
    '',
    'Implement the plan and add or run tests that prove the required user behaviors directly through real entrypoints (no mocking core persistence or process boundaries).',
  );
  return sections.join('\n');
};

export const buildPlanDynamicTail = ({
  actionType,
  stepId = null,
  stepObjective = null,
  attemptNumber,
  attemptId = null,
  handoffContext = '',
  fixContext = null,
  deadEnds = [],
  integrationContext = null,
}: {
  actionType: 'implement' | 'fix' | 'integration-fix';
  stepId?: string | null;
  stepObjective?: string | null;
  attemptNumber: number;
  attemptId?: string | null;
  handoffContext?: string;
  fixContext?: PlanFixContext | null;
  deadEnds?: readonly LoopDeadEndEntry[];
  integrationContext?: PlanIntegrationFixContext | null;
}): string => {
  const lines: string[] = [
    `# Current Execution Turn (action=${actionType}, attempt=${attemptNumber})`,
  ];
  if (stepId) lines.push(`Step: ${stepId}${stepObjective ? ` — ${stepObjective}` : ''}`);
  if (attemptId) lines.push(`Attempt ID: ${attemptId}`);

  if (handoffContext.trim()) {
    lines.push('', '## Latest Handoff', handoffContext.trim());
  }

  if (deadEnds.length > 0) {
    lines.push('', '## Prior Failed Hypotheses (Dead-End Journal — do not repeat these)');
    for (const entry of deadEnds) {
      const prefix = entry.attemptNumber ? `Attempt #${entry.attemptNumber}` : 'Prior attempt';
      lines.push(`- ${prefix}: error=${entry.errorSignature} | tried=${entry.summary}`);
      if (entry.expected) lines.push(`  Expected: ${entry.expected}`);
      if (entry.observed) lines.push(`  Observed: ${entry.observed}`);
    }
  }

  if (fixContext) {
    lines.push('', `## Verification Failure (attempt ${fixContext.attemptNumber})`, `Failure summary: ${fixContext.failureSummary}`);
    if (fixContext.unmetRequirements.length > 0) {
      lines.push('', '### Unmet Requirements');
      for (const item of fixContext.unmetRequirements) {
        lines.push(`- [${item.id}] ${item.statement}`);
        if (item.expected) lines.push(`  Expected: ${item.expected}`);
        if (item.observed) lines.push(`  Observed: ${item.observed}`);
      }
    }
    if (fixContext.verificationOutputs.length > 0) {
      lines.push('', '### Observed Verification Failures');
      for (const output of fixContext.verificationOutputs) {
        const header = [
          output.obligationId,
          output.commandRef ? `command=${output.commandRef}` : null,
          output.exitCode !== undefined && output.exitCode !== null ? `exitCode=${output.exitCode}` : null,
        ].filter(Boolean).join(' · ');
        lines.push(`- ${header}`);
        if (output.errorSummary) lines.push(`  Error: ${output.errorSummary}`);
        if (output.outputExcerpt) lines.push(`  Output: ${output.outputExcerpt}`);
      }
    }
  }

  if (integrationContext) {
    const heading = integrationContext.conflictKind === 'git-conflict'
      ? '## Integration Merge Conflict Resolution'
      : '## Integration Verification Failure Resolution';
    lines.push('', heading, 'Multiple parallel work tracks were merged into this integration workspace.');
    for (const worker of integrationContext.workerSummaries) {
      lines.push(`- [${worker.trackId}] ${worker.title}: ${worker.summary}`);
      if (worker.changedPaths.length > 0) {
        lines.push(`  Changed files: ${worker.changedPaths.join(', ')}`);
      }
    }
    if (integrationContext.conflictFiles.length > 0) {
      lines.push(`Conflicted files: ${integrationContext.conflictFiles.join(', ')}`);
    }
    if (integrationContext.conflictExcerpt) {
      lines.push('```diff', integrationContext.conflictExcerpt.slice(0, 4000), '```');
    }
    if (integrationContext.verificationFailure) {
      lines.push(integrationContext.verificationFailure.slice(0, 4000));
    }
  }

  lines.push(
    '',
    'Complete the current work, verify real behavior locally, explain which test/command proves each requirement in summary, and respond with the 3-field status JSON.',
  );
  return lines.join('\n');
};

export const buildPlanSessionPrompt = ({
  staticPrefix,
  dynamicTail,
}: {
  staticPrefix: string;
  dynamicTail: string;
}): string => `${staticPrefix}\n\n---\n\n${dynamicTail}`;

export const buildPlanParallelWorkerPrompt = ({
  staticPrefix,
  trackIndex,
  totalTracks,
  trackTitle,
  stepId = null,
}: {
  staticPrefix: string;
  trackIndex: number;
  totalTracks: number;
  trackTitle: string;
  stepId?: string | null;
}): string => buildPlanSessionPrompt({
  staticPrefix,
  dynamicTail: [
    `# Parallel Work Track ${trackIndex + 1} of ${totalTracks}`,
    ...(stepId ? [`Step: ${stepId}`] : []),
    `Assigned track: ${trackTitle}`,
    '',
    'Implement your assigned track cleanly in this isolated workspace, verify relevant behavior locally, and respond with the 3-field status JSON.',
  ].join('\n'),
});
