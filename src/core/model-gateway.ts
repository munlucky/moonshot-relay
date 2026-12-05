import { createDefaultBudgetPolicy, type BudgetPolicy } from '../contracts/policy.js';
import type { RunStore } from '../storage/run-store.js';

export type BudgetExceededReason =
  | 'max_total_model_calls_exceeded'
  | 'max_slice_model_calls_exceeded';

export type ModelGatewayOutcome<T> =
  | {
      allowed: true;
      value: T;
      totalModelCalls: number;
      sliceModelCalls: number;
    }
  | {
      allowed: false;
      reason: BudgetExceededReason;
      totalModelCalls: number;
      sliceModelCalls: number;
    };

export interface ModelGatewayOptions {
  store: RunStore;
  budget?: Partial<BudgetPolicy>;
}

/**
 * Single shared execution boundary for ALL model invocations
 * (coding worker turns, Jev judgment calls, and Jev retries).
 *
 * Enforces budget limits per continuous loop invocation (`run` / `resume`)
 * while preserving cumulative call counts in RunStore for observability.
 */
export class ModelGateway {
  private readonly store: RunStore;
  readonly budget: BudgetPolicy;
  private loopTotalCalls = 0;
  private readonly loopSliceCalls = new Map<string, number>();

  constructor(options: ModelGatewayOptions) {
    this.store = options.store;
    this.budget = createDefaultBudgetPolicy(options.budget);
  }

  resetLoopWindow(): void {
    this.loopTotalCalls = 0;
    this.loopSliceCalls.clear();
  }

  async invoke<T>(
    input: { runId: string; sliceId: string | null },
    fn: () => Promise<T>,
  ): Promise<ModelGatewayOutcome<T>> {
    const counts = this.store.getModelCallCounts(input.runId, input.sliceId);
    const currentLoopSliceCalls = input.sliceId !== null
      ? (this.loopSliceCalls.get(input.sliceId) ?? 0)
      : 0;

    if (this.loopTotalCalls >= this.budget.maxTotalModelCalls) {
      return {
        allowed: false,
        reason: 'max_total_model_calls_exceeded',
        totalModelCalls: counts.totalModelCalls,
        sliceModelCalls: counts.sliceModelCalls,
      };
    }
    if (input.sliceId !== null && currentLoopSliceCalls >= this.budget.maxSliceModelCalls) {
      return {
        allowed: false,
        reason: 'max_slice_model_calls_exceeded',
        totalModelCalls: counts.totalModelCalls,
        sliceModelCalls: counts.sliceModelCalls,
      };
    }

    this.loopTotalCalls += 1;
    if (input.sliceId !== null) {
      this.loopSliceCalls.set(input.sliceId, currentLoopSliceCalls + 1);
    }

    const updated = this.store.incrementModelCall(input.runId, input.sliceId);
    const value = await fn();
    return {
      allowed: true,
      value,
      totalModelCalls: updated.totalModelCalls,
      sliceModelCalls: updated.sliceModelCalls,
    };
  }
}
