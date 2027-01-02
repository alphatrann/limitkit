import { Algorithm, AlgorithmConfig } from '@limitkit/core';
import { InMemoryCompatible, InMemoryStore } from './src';

/** Consume a single op and return its result. */
export async function consumeOne(
  store: InMemoryStore,
  key: string,
  algorithm: Algorithm<AlgorithmConfig> & InMemoryCompatible<any>,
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
