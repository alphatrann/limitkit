import {
  Algorithm,
  AlgorithmConfig,
  RateLimitRuleResult,
} from '@limitkit/core';
import {
  PostgresCompatible,
  PostgresLogCompatible,
  PostgresStore,
} from './src';

/** Consume a single op and return its result. */
export async function consumeOne(
  store: PostgresStore,
  key: string,
  algorithm: Algorithm<AlgorithmConfig> &
    (PostgresCompatible<any> | PostgresLogCompatible),
  now: number,
  cost: number = 1,
): Promise<RateLimitRuleResult> {
  const [result] = await store.consume({
    ops: [{ key, algorithm, cost }],
    gate: 0,
    now,
  });
  return result;
}
