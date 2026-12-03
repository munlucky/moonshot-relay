// Deterministic plan-to-contract intake for `kernel next --plan`.
// Preserves user requirements verbatim without extra LLM planning calls or
// upfront file-path guessing. Recognizes explicit sequential steps or parallel
// tracks only when declared in the plan text.

export interface PlanStepUnit {
  id: string;
  title: string;
  mode: 'sequential' | 'parallel';
}

export interface PlanTaskContractInput extends Record<string, unknown> {
  objective: string;
  acceptance: string[];
  constraints?: string[];
  nonGoals?: string[];
  taskClass: string;
  behaviorChanging: boolean;
}

export interface PlanIntakeResult {
  objective: string;
  acceptance: string[];
  constraints: string[];
  nonGoals: string[];
  executionMode: 'single' | 'sequential' | 'parallel';
  units: PlanStepUnit[];
  rawPlan: string;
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

export interface PlanSequentialHandoff {
  completedSteps: Array<{
    stepId: string;
    title: string;
    summary: string;
    changedPaths: string[];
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

export const parsePlanToTaskContract = (
  planText: string,
): PlanIntakeResult => {
  const rawPlan = stripBom(String(planText || '')).replace(/\r\n/gu, '\n').trim();
  if (!rawPlan) {
    throw Object.assign(new Error('Plan input is empty'), {
      code: 'plan_input_empty',
    });
  }

  const lines = rawPlan.split('\n');
  let titleObjective: string | null = null;
  let currentSection: 'body' | 'acceptance' | 'constraints' | 'nonGoals' | 'sequential' | 'parallel' = 'body';
  const sectionAcceptance: string[] = [];
  const bodyBullets: string[] = [];
  const bodyProse: string[] = [];
  const constraints: string[] = [];
  const nonGoals: string[] = [];
  const sequentialTitles: string[] = [];
  const parallelTitles: string[] = [];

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
    ? normalizedParallel.map((title, index) => ({ id: `parallel-${index + 1}`, title, mode: 'parallel' }))
    : executionMode === 'sequential'
      ? normalizedSequential.map((title, index) => ({ id: `seq-${index + 1}`, title, mode: 'sequential' }))
      : [];

  const objective = titleObjective || cleanLine(bodyProse[0] || rawPlan);
  const acceptance = uniqueNonEmpty(
    sectionAcceptance.length > 0
      ? sectionAcceptance
      : bodyBullets.length > 0
        ? bodyBullets
        : units.length > 0
          ? units.map((unit) => unit.title)
          : splitSentences(bodyProse.length > 0 ? bodyProse.join('\n') : rawPlan),
  );
  const normalizedConstraints = uniqueNonEmpty(constraints);
  const normalizedNonGoals = uniqueNonEmpty(nonGoals);

  const taskContract: PlanTaskContractInput = {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    ...(normalizedConstraints.length > 0 ? { constraints: normalizedConstraints } : {}),
    ...(normalizedNonGoals.length > 0 ? { nonGoals: normalizedNonGoals } : {}),
    taskClass: 'feature',
    behaviorChanging: true,
  };

  return {
    objective,
    acceptance: acceptance.length > 0 ? acceptance : [objective],
    constraints: normalizedConstraints,
    nonGoals: normalizedNonGoals,
    executionMode,
    units,
    rawPlan,
    taskContract,
  };
};

export const buildPlanDeveloperInstructions = (): string => [
  'You are the product developer working directly inside this repository.',
  'Read the codebase, implement the requested plan, and verify real user behavior with the project commands or tests.',
  'Do not invoke any Moonshot Relay or Kernel CLI/MCP commands, do not search Kernel source files, and do not write contract or report JSON files.',
  'When finished (or if blocked by an external constraint or missing user decision), respond with the required 3-field JSON object: status ("ready" or "blocked"), summary, and blocker (null when ready).',
].join('\n');

export const buildPlanInitialPrompt = ({
  planText,
  acceptance,
  constraints,
  nonGoals,
}: {
  planText: string;
  acceptance: readonly string[];
  constraints?: readonly string[];
  nonGoals?: readonly string[];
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
  sections.push(
    '',
    'Implement the plan and add or run tests that prove the required user behaviors directly (including end-to-end behavior where applicable).',
  );
  return sections.join('\n');
};

export const buildPlanSequentialStepPrompt = ({
  planText,
  stepIndex,
  totalSteps,
  stepTitle,
  acceptance,
  constraints,
  nonGoals,
  handoff,
}: {
  planText: string;
  stepIndex: number;
  totalSteps: number;
  stepTitle: string;
  acceptance: readonly string[];
  constraints?: readonly string[];
  nonGoals?: readonly string[];
  handoff?: PlanSequentialHandoff | null;
}): string => {
  const sections = [
    `# Sequential Work Step ${stepIndex + 1} of ${totalSteps}`,
    `Current focus: ${stepTitle}`,
    '',
    '## Overall Task Plan',
    planText.trim(),
  ];
  if (handoff && handoff.completedSteps.length > 0) {
    sections.push('', '## Previous Step Handoff');
    for (const prev of handoff.completedSteps) {
      sections.push(`- ${prev.stepId} (${prev.title}): ${prev.summary}`);
      if (prev.changedPaths.length > 0) {
        sections.push(`  Changed files: ${prev.changedPaths.join(', ')}`);
      }
    }
  }
  if (acceptance.length > 0) {
    sections.push(
      '',
      '## Overall Required User Behaviors',
      ...acceptance.map((item, index) => `${index + 1}. ${item}`),
    );
  }
  if (constraints && constraints.length > 0) {
    sections.push('', '## Constraints', ...constraints.map((item) => `- ${item}`));
  }
  if (nonGoals && nonGoals.length > 0) {
    sections.push('', '## Non-Goals', ...nonGoals.map((item) => `- ${item}`));
  }
  sections.push(
    '',
    'Complete the current sequential step, verify your changes locally, and respond with the 3-field status JSON.',
  );
  return sections.join('\n');
};

export const buildPlanParallelWorkerPrompt = ({
  planText,
  trackIndex,
  totalTracks,
  trackTitle,
  acceptance,
  constraints,
  nonGoals,
}: {
  planText: string;
  trackIndex: number;
  totalTracks: number;
  trackTitle: string;
  acceptance: readonly string[];
  constraints?: readonly string[];
  nonGoals?: readonly string[];
}): string => {
  const sections = [
    `# Parallel Work Track ${trackIndex + 1} of ${totalTracks}`,
    `Assigned track: ${trackTitle}`,
    '',
    '## Overall Task Plan',
    planText.trim(),
  ];
  if (acceptance.length > 0) {
    sections.push(
      '',
      '## Overall Required User Behaviors',
      ...acceptance.map((item, index) => `${index + 1}. ${item}`),
    );
  }
  if (constraints && constraints.length > 0) {
    sections.push('', '## Constraints', ...constraints.map((item) => `- ${item}`));
  }
  if (nonGoals && nonGoals.length > 0) {
    sections.push('', '## Non-Goals', ...nonGoals.map((item) => `- ${item}`));
  }
  sections.push(
    '',
    'Implement your assigned track cleanly in this isolated workspace, run relevant tests, and respond with the 3-field status JSON.',
  );
  return sections.join('\n');
};

export const buildPlanIntegrationFixPrompt = ({
  planText,
  acceptance,
  context,
}: {
  planText: string;
  acceptance: readonly string[];
  context: PlanIntegrationFixContext;
}): string => {
  const heading = context.conflictKind === 'git-conflict'
    ? '# Integration Merge Conflict Resolution'
    : '# Integration Verification Failure Resolution';
  const lines = [
    heading,
    'Multiple parallel work tracks were merged into this integration workspace. Both tracks\' changes are present here.',
    '',
    '## Overall Task Plan',
    planText.trim(),
    '',
    '## Parallel Track Summaries',
  ];
  for (const worker of context.workerSummaries) {
    lines.push(`- [${worker.trackId}] ${worker.title}: ${worker.summary}`);
    if (worker.changedPaths.length > 0) {
      lines.push(`  Changed files: ${worker.changedPaths.join(', ')}`);
    }
  }
  if (context.conflictKind === 'git-conflict') {
    lines.push('', '## Merge Conflicts to Resolve');
    if (context.conflictFiles.length > 0) {
      lines.push(`Conflicted files: ${context.conflictFiles.join(', ')}`);
    }
    if (context.conflictExcerpt) {
      lines.push('```diff', context.conflictExcerpt.slice(0, 4000), '```');
    }
    lines.push('', 'Resolve every merge conflict preserving both tracks\' intended behavior, remove all conflict markers, verify tests pass, and respond with the 3-field status JSON.');
  } else {
    lines.push('', '## Integration Test Failure');
    if (context.verificationFailure) {
      lines.push(context.verificationFailure.slice(0, 4000));
    }
    lines.push('', 'Fix the integration incompatibility between the merged tracks so all required behaviors and tests pass, then respond with the 3-field status JSON.');
  }
  if (acceptance.length > 0) {
    lines.push('', '## Required User Behaviors', ...acceptance.map((item, index) => `${index + 1}. ${item}`));
  }
  return lines.join('\n');
};

export const buildPlanFixPrompt = (fix: PlanFixContext): string => {
  const lines = [
    `Verification failed on attempt ${fix.attemptNumber}. Fix the product implementation or tests in this repository so every required behavior passes.`,
    '',
    `Failure summary: ${fix.failureSummary}`,
  ];
  if (fix.unmetRequirements.length > 0) {
    lines.push('', '## Unmet Requirements');
    for (const item of fix.unmetRequirements) {
      lines.push(`- [${item.id}] ${item.statement}`);
      if (item.expected) lines.push(`  Expected: ${item.expected}`);
      if (item.observed) lines.push(`  Observed: ${item.observed}`);
    }
  }
  if (fix.verificationOutputs.length > 0) {
    lines.push('', '## Observed Verification Failures');
    for (const output of fix.verificationOutputs) {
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
  lines.push(
    '',
    'Inspect the failure, fix the root cause, verify locally, and respond with the 3-field status JSON.',
  );
  return lines.join('\n');
};
