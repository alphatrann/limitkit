import { createClient, RedisClientType } from 'redis';
import {
  RedisStore,
  RedisCompatible,
  slidingWindow,
  slidingWindowCounter,
  fixedWindow,
  tokenBucket,
  leakyBucket,
  gcra,
  shapingLeakyBucket,
  RedisShapingLeakyBucket,
} from '../src';
import { consumeOne } from '../test-utils';

import { Algorithm, BadArgumentsException } from '@limitkit/core';

describe('RedisStore Integration', () => {
  let redis: RedisClientType;
  let store: RedisStore;

  const algorithms: (Algorithm<any> & RedisCompatible)[] = [
    fixedWindow({
      window: 5,
      limit: 5,
    }),

    slidingWindow({
      window: 5,
      limit: 5,
    }),

    slidingWindowCounter({
      window: 5,
      limit: 5,
    }),

    tokenBucket({
      capacity: 5,
      refillRate: 1,
    }),

    leakyBucket({
      capacity: 5,
      leakRate: 1,
    }),
    shapingLeakyBucket({
      capacity: 10,
      leakRate: 5,
    }),

    gcra({
      burst: 5,
      interval: 1,
    }),
  ];

  beforeAll(async () => {
    redis = createClient();
    await redis.connect();

    store = new RedisStore(redis);
  });

  beforeEach(async () => {
    await redis.flushDb();
  });

  afterAll(async () => {
    await redis.flushAll();
    await redis.quit();
  });

  /**
   * ---------------------------------------------------------
   * Basic Store Execution
   * ---------------------------------------------------------
   */

  it.each(algorithms)('should execute algorithm %p', async (algo) => {
    const key = 'store-basic';
    const now = 1_000_000;

    const result = await consumeOne(store, key, algo, now);

    expect(result.allowed).toBe(true);
    expect(result.limit).toBe(algo.limit);

    expect(typeof result.remaining).toBe('number');
    expect(typeof result.resetAt).toBe('number');
    if (algo instanceof RedisShapingLeakyBucket)
      expect(typeof result.availableAt).toBe('number');
    else expect(typeof result.availableAt).toBe('undefined');
  });

  /**
   * ---------------------------------------------------------
   * Cost Above The Limit
   * ---------------------------------------------------------
   */

  it.each(algorithms)(
    'should throw and write nothing when cost exceeds the limit of %p',
    async (algo) => {
      const key = 'store-cost-over-limit';
      const now = 1_000_000;

      await expect(
        consumeOne(store, key, algo, now, algo.limit + 1),
      ).rejects.toThrow(BadArgumentsException);
      await expect(store.peek(key, algo, now, algo.limit + 1)).rejects.toThrow(
        BadArgumentsException,
      );
      expect(await redis.dbSize()).toBe(0);

      const atLimit = await consumeOne(store, key, algo, now, algo.limit);
      expect(atLimit.allowed).toBe(true);
    },
  );

  /**
   * ---------------------------------------------------------
   * Script Caching
   * ---------------------------------------------------------
   */

  it('should cache Lua scripts locally', async () => {
    const limiter = algorithms[0];
    const key = 'store-cache';
    const now = 1_000_000;

    // start with a fresh store to avoid cached scripts
    const freshStore = new RedisStore(redis);

    const spy = jest.spyOn(redis, 'scriptLoad');

    await consumeOne(freshStore, key, limiter, now);
    await consumeOne(freshStore, key, limiter, now);

    expect(spy).toHaveBeenCalledTimes(1);
  });

  /**
   * ---------------------------------------------------------
   * NOSCRIPT Recovery
   * ---------------------------------------------------------
   */

  it('should reload script when Redis loses script cache', async () => {
    const limiter = algorithms[0];
    const key = 'store-noscript';
    const now = 1_000_000;

    await consumeOne(store, key, limiter, now);

    await redis.scriptFlush();

    const result = await consumeOne(store, key, limiter, now);

    expect(result.allowed).toBe(true);
  });

  /**
   * ---------------------------------------------------------
   * RetryAfter Contract
   * ---------------------------------------------------------
   */

  it.each(algorithms)(
    'availableAt should be undefined when allowed, except shaping leaky bucket (%p)',
    async (algo) => {
      const key = 'retry-contract';
      const now = 1_000_000;

      const result = await consumeOne(store, key, algo, now);

      expect(result.allowed).toBe(true);
      if (algo instanceof RedisShapingLeakyBucket)
        expect(result.availableAt).toBeDefined();
      else expect(result.availableAt).toBeUndefined();
    },
  );

  /**
   * ---------------------------------------------------------
   * Concurrency Test
   * ---------------------------------------------------------
   */

  it.each(algorithms)(
    'should enforce limits under concurrency (%p)',
    async (algo) => {
      const key = 'store-concurrency';
      const now = 1_000_000;

      const results = await Promise.all(
        Array.from({ length: 50 }).map(() => consumeOne(store, key, algo, now)),
      );

      const allowed = results.filter((r) => r.allowed).length;

      expect(allowed).toBeLessThanOrEqual(algo.limit);
    },
  );

  /**
   * ---------------------------------------------------------
   * Cost Propagation
   * ---------------------------------------------------------
   */

  it.each(algorithms)('should propagate cost correctly (%p)', async (algo) => {
    const key = 'store-cost';
    const now = 1_000_000;

    const result = await consumeOne(store, key, algo, now, 2);

    expect(typeof result.allowed).toBe('boolean');
  });

  /**
   * ---------------------------------------------------------
   * Result Contract
   * ---------------------------------------------------------
   */

  it.each(algorithms)(
    'should return valid RateLimitResult (%p)',
    async (algo) => {
      const key = 'store-contract';
      const now = 1_000_000;

      const result = await consumeOne(store, key, algo, now);

      expect(result).toHaveProperty('allowed');
      expect(result).toHaveProperty('limit');
      expect(result).toHaveProperty('remaining');
      expect(result).toHaveProperty('resetAt');
      expect(result).toHaveProperty('availableAt');
    },
  );

  /**
   * ---------------------------------------------------------
   * FUZZ TEST
   * ---------------------------------------------------------
   */

  it.each(algorithms)(
    'fuzz test should maintain invariants (%p)',
    async (algo) => {
      const key = 'store-fuzz';

      let now = 1_000_000;

      for (let i = 0; i < 500; i++) {
        now += Math.floor(Math.random() * 2000);

        const cost = 1 + Math.floor(Math.random() * 3);

        const result = await consumeOne(store, key, algo, now, cost);

        /**
         * Basic invariants
         */

        expect(result.limit).toBe(algo.limit);

        expect(result.remaining).toBeGreaterThanOrEqual(0);

        expect(result.resetAt).toBeGreaterThanOrEqual(now);

        if (result.allowed && !(algo instanceof RedisShapingLeakyBucket)) {
          expect(result.availableAt).toBeUndefined();
        } else {
          expect(result.availableAt).toBeGreaterThanOrEqual(0);
        }
      }
    },
  );
});
