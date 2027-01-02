import { Algorithm } from './algorithm';
import { AlgorithmConfig } from './algorithm-config';
import { RateLimitRuleResult } from './rate-limit-result';

/**
 * One counter to check, and to charge if the request passes.
 *
 * @template A - The algorithm contract the store can run.
 */
export interface StoreOp<
  A extends Algorithm<AlgorithmConfig> = Algorithm<AlgorithmConfig>,
> {
  /** Stored key. Unique within a {@link StoreRequest}. */
  key: string;

  /** Algorithm and configuration to apply. */
  algorithm: A;

  /** Weight of this request against the counter. */
  cost: number;
}

/**
 * Decides whether a request passes, given one result per op.
 *
 * A number is an index into {@link StoreRequest.ops} and passes when that op
 * does. `all` passes when every child does, so an empty `all` always passes.
 * `any` passes when at least one child does.
 */
export type Gate = number | { mode: 'all' | 'any'; rules: Gate[] };

/**
 * Everything a store needs to decide one request.
 */
export interface StoreRequest<
  A extends Algorithm<AlgorithmConfig> = Algorithm<AlgorithmConfig>,
> {
  /** The counters involved. An op the gate doesn't mention is only reported. */
  ops: StoreOp<A>[];

  /** How the ops combine into one decision. */
  gate: Gate;

  /** Unix timestamp in milliseconds. */
  now: number;
}

/**
 * Interface for a storage backend that tracks rate limiting state.
 *
 * Implementations can use various backends (in-memory, Redis, DynamoDB, etc.)
 * to persist the request counts and windows needed by rate limiting algorithms.
 */
export interface Store {
  /**
   * Check every op, then charge the ones the gate lets through, as one atomic
   * step. If the gate rejects, nothing is charged.
   *
   * To implement it: lock the keys, compute each op's result without writing,
   * pass the results to {@link opsToCharge}, and write only the ops it returns.
   * If any op throws, write nothing.
   *
   * @returns One result per op, in the order of `ops`. An op that passed its own
   * check but wasn't charged still reports the result it would have had.
   */
  consume(request: StoreRequest): Promise<RateLimitRuleResult[]>;

  /**
   * Returns the result one op would get right now, but writes nothing
   * — no state update, no TTL refresh, no sliding-window entry or eviction, and
   * no key creation.
   *
   * Optional: `RateLimiter.peek` throws a clear error for stores without it.
   *
   * @template TConfig - Algorithm-dependent configuration schema
   * @param key - The stored key
   * @param algorithm - The rate limiting algorithm configuration to apply
   * @param now - Unix timestamp in milliseconds
   * @param cost - The weight of the request. Defaults to 1.
   */
  peek?<TConfig extends AlgorithmConfig>(
    key: string,
    algorithm: Algorithm<TConfig>,
    now: number,
    cost?: number,
  ): Promise<RateLimitRuleResult>;
}
