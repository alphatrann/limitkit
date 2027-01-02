import { RateLimitRuleResult } from '@limitkit/core';

/**
 * Represents a strategy that can be executed in-memory.
 * @template TConfig - The configuration schema for the algorithm.
 */
export interface InMemoryCompatible<TState> {
  /**
   * Computes the next state based on the configuration and given parameters
   * @param state Algorithm-dependent state
   * @param now Current Unix timestamp in millisecond
   * @param cost Optional cost/weight of each request. Defaults to 1 if not specified.
   * @returns {{state: TState; output: RateLimitRuleResult}} The next state and the rate limit result
   */
  process(
    state: TState | undefined,
    now: number,
    cost?: number,
  ): {
    state: TState;
    output: RateLimitRuleResult;
  };

  /**
   * Read-only counterpart of {@link InMemoryCompatible.process}: returns the
   * output `process` would produce, without mutating `state`.
   *
   * Required if `process` mutates `state`. The store checks every op before it
   * charges any, in `consume` as well as `peek`. Without this method it checks by
   * calling `process` on the stored state and discarding the new one, so a
   * mutating `process` would charge requests that are then rejected, and charge
   * allowed ones twice.
   *
   * Omit it if `process` returns a new state and leaves `state` intact.
   */
  peek?(
    state: TState | undefined,
    now: number,
    cost?: number,
  ): RateLimitRuleResult;
}
