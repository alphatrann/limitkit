import {
  Algorithm,
  AlgorithmConfig,
  opsToCharge,
  RateLimitRuleResult,
  Store,
  StoreOp,
  StoreRequest,
} from '@limitkit/core';
import { InMemoryCompatible, State } from './types';

type InMemoryAlgorithm = Algorithm<AlgorithmConfig> & InMemoryCompatible<any>;

/**
 * Keeps rate limit state in a `Map` inside the current process.
 *
 * State is lost when the process exits and isn't shared between processes or
 * between `InMemoryStore` instances. Keys are used as given: `RateLimiter`
 * already adds the rule and algorithm config to them.
 *
 * `consume` checks and charges every op without awaiting in between, so
 * concurrent calls can't interleave and no locking is needed.
 *
 * @example
 * ```typescript
 * import { InMemoryStore, fixedWindow } from "@limitkit/memory";
 *
 * const store = new InMemoryStore();
 * const algorithm = fixedWindow({ window: 60, limit: 100 });
 * const [result] = await store.consume({
 *   ops: [{ key: "user-123", algorithm, cost: 1 }],
 *   gate: 0,
 *   now: Date.now(),
 * });
 * ```
 *
 * @implements {Store}
 */
export class InMemoryStore implements Store {
  private map = new Map<string, State>();

  // Never `await` in here: this must run as one synchronous block to be atomic.
  async consume({
    ops,
    gate,
    now,
  }: StoreRequest<InMemoryAlgorithm>): Promise<RateLimitRuleResult[]> {
    for (const { algorithm } of ops) algorithm.validate();
    const results = ops.map((op) => this.check(op, now));
    for (const i of opsToCharge(gate, results)) {
      const { key, algorithm, cost } = ops[i];
      const { state, output } = algorithm.process(this.map.get(key), now, cost);
      this.map.set(key, state);
      results[i] = output;
    }
    return results;
  }

  /**
   * Returns the result one op would get from {@link InMemoryStore.consume} right
   * now, without storing anything: no key is created and no window advances.
   */
  async peek<TState extends State, TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig> & InMemoryCompatible<TState>,
    now: number,
    cost: number = 1,
  ): Promise<RateLimitRuleResult> {
    algorithm.validate();
    return this.check({ key, algorithm, cost }, now);
  }

  /** Computes an op's result without writing. */
  private check(
    { key, algorithm, cost }: StoreOp<InMemoryAlgorithm>,
    now: number,
  ): RateLimitRuleResult {
    const state = this.map.get(key);
    return algorithm.peek
      ? algorithm.peek(state, now, cost)
      : algorithm.process(state, now, cost).output;
  }
}
