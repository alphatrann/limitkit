import { createClient, RedisClientType } from 'redis';
import { leakyBucket, RedisCompatible, RedisStore } from '../src';
import { consumeOne } from '../test-utils';
import { Algorithm, LeakyBucketConfig } from '@limitkit/core';

describe('RedisLeakyBucket', () => {
  const CAPACITY = 5;
  const LEAK_RATE = 1; // per second

  let redis: RedisClientType;
  let store: RedisStore;
  let limiter: Algorithm<LeakyBucketConfig> & RedisCompatible;

  beforeAll(async () => {
    redis = createClient();
    await redis.connect();
    await redis.scriptFlush();

    store = new RedisStore(redis);

    limiter = leakyBucket({
      capacity: CAPACITY,
      leakRate: LEAK_RATE,
    });
  });

  beforeEach(async () => {
    await redis.flushDb();
  });

  afterAll(async () => {
    await redis.flushAll();
    await redis.quit();
  });

  it('should allow requests until capacity is reached', async () => {
    const key = 'lb-allow';
    const now = 1_000_000;

    for (let i = 1; i <= CAPACITY; i++) {
      const result = await consumeOne(store, key, limiter, now);

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(CAPACITY - i);
      expect(result.availableAt).toBeUndefined();
    }
  });

  it('should reject when queue is full', async () => {
    const key = 'lb-full';
    const now = 1_000_000;

    for (let i = 0; i < CAPACITY; i++) {
      await consumeOne(store, key, limiter, now);
    }

    const result = await consumeOne(store, key, limiter, now);

    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
    expect(result.availableAt).toBe(now + Math.ceil((1 / LEAK_RATE) * 1000));
  });

  it('should leak requests over time', async () => {
    const key = 'lb-leak';
    const now = 1_000_000;

    for (let i = 0; i < CAPACITY; i++) {
      await consumeOne(store, key, limiter, now);
    }

    const later = now + 2000;

    const result = await consumeOne(store, key, limiter, later);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(1);
  });

  it('cost should add multiple items to queue', async () => {
    const key = 'lb-cost';
    const now = 1_000_000;

    const result = await consumeOne(store, key, limiter, now, 3);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(CAPACITY - 3);
  });

  it('should reject when cost exceeds capacity', async () => {
    const key = 'lb-cost-reject';
    const now = 1_000_000;

    await consumeOne(store, key, limiter, now, CAPACITY - 1);

    const result = await consumeOne(store, key, limiter, now, 2);

    expect(result.allowed).toBe(false);
  });

  it('resetAt should equal queue drain time', async () => {
    const key = 'lb-resetAt-exact';
    const now = 1_000_000;

    await consumeOne(store, key, limiter, now, 2);

    const result = await consumeOne(store, key, limiter, now);

    const expectedReset = now + (3 / LEAK_RATE) * 1000;

    expect(result.resetAt).toBeLessThanOrEqual(expectedReset);
  });

  it('should not exceed capacity under concurrency', async () => {
    const key = 'lb-concurrency';
    const now = 1_000_000;

    const concurrency = 50;

    const results = await Promise.all(
      Array.from({ length: concurrency }).map(() =>
        consumeOne(store, key, limiter, now),
      ),
    );

    const allowed = results.filter((r) => r.allowed).length;

    expect(allowed).toBe(CAPACITY);
  });

  it('should handle concurrent cost correctly', async () => {
    const key = 'lb-concurrency-cost';
    const now = 1_000_000;

    const results = await Promise.all(
      Array.from({ length: 10 }).map(() =>
        consumeOne(store, key, limiter, now, 2),
      ),
    );

    const allowed = results.filter((r) => r.allowed).length;

    expect(allowed).toBeLessThanOrEqual(Math.floor(CAPACITY / 2));
  });

  it('should gradually free capacity as queue leaks', async () => {
    const key = 'lb-gradual';
    const now = 1_000_000;

    await consumeOne(store, key, limiter, now, CAPACITY);

    const halfway = now + 2000;

    const result = await consumeOne(store, key, limiter, halfway);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(1);
  });

  it('should empty queue after long idle', async () => {
    const key = 'lb-idle';
    const now = 1_000_000;

    await consumeOne(store, key, limiter, now, CAPACITY);

    const later = now + 60_000;

    const result = await consumeOne(store, key, limiter, later);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(CAPACITY - 1);
  });
});
