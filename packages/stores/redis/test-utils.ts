import { Algorithm, AlgorithmConfig } from '@limitkit/core';
import { RedisCompatible, RedisStore } from './src';

/** Consume a single op and return its result. */
export async function consumeOne(
  store: RedisStore,
  key: string,
  algorithm: Algorithm<AlgorithmConfig> & RedisCompatible,
  now: number,
  cost = 1,
) {
  const [result] = await store.consume({
    ops: [{ key, algorithm, cost }],
    gate: 0,
    now,
  });
  return result;
}
