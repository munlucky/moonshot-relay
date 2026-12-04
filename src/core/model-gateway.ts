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
 */
export class ModelGateway {
  private readonly store: RunStore;
  readonly budget: BudgetPolicy;

  constructor(options: ModelGatewayOptions) {
    this.store = options.store;
    this.budget = createDefaultBudgetPolicy(options.budget);
  }

  async invoke<T>(
    input: { runId: string; sliceId: string | null },
    fn: () => Promise<T>,
  ): Promise<ModelGatewayOutcome<T>> {
    const counts = this.store.getModelCallCounts(input.runId, input.sliceId);
    if (counts.totalModelCalls >= this.budget.maxTotalModelCalls) {
      return {
        allowed: false,
        reason: 'max_total_model_calls_exceeded',
        totalModelCalls: counts.totalModelCalls,
        sliceModelCalls: counts.sliceModelCalls,
      };
    }
    if (input.sliceId !== null && counts.sliceModelCalls >= this.budget.maxSliceModelCalls) {
      return {
        allowed: false,
        reason: 'max_slice_model_calls_exceeded',
        totalModelCalls: counts.totalModelCalls,
        sliceModelCalls: counts.sliceModelCalls,
      };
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
