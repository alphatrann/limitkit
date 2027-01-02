import { BadArgumentsException, LimitRule, RateLimiter } from '@limitkit/core';
import {
  fixedWindow,
  gcra,
  InMemoryStore,
  leakyBucket,
  shapingLeakyBucket,
  slidingWindow,
  slidingWindowCounter,
  tokenBucket,
} from '../src';
import { consumeOne } from '../test-utils';

const now = 1_000_000;

/** Everything the store holds, to prove that a call wrote nothing. */
const snapshot = (store: InMemoryStore) =>
  JSON.stringify([...(store as any).map]);

/** A rule whose quota doesn't come back while the test runs. */
const rule = (
  name: string,
  limit: number,
  extra: Partial<LimitRule> = {},
): LimitRule => ({
  name,
  key: 'k',
  policy: slidingWindow({ limit, window: 1e6 }),
  ...extra,
});

/** What's left of a rule's quota, read through a zero-cost probe. */
async function remaining(store: InMemoryStore, target: LimitRule) {
  const probe = new RateLimiter({ store, rules: [{ ...target, cost: 0 }] });
  return (await probe.peek({})).rules[0].remaining;
}

describe('RateLimiter.consume with InMemoryStore', () => {
  let store: InMemoryStore;
  beforeEach(() => {
    store = new InMemoryStore();
  });

  it('charges no rule when a later one keeps rejecting', async () => {
    const a = rule('a', 100);
    const b = rule('b', 1);
    const limiter = new RateLimiter({ store, rules: [a, b] });
    await limiter.consume({});

    for (let i = 0; i < 50; i++)
      expect((await limiter.consume({})).failedRule).toBe('b');

    expect(await remaining(store, a)).toBe(99);
  });

  it('stays exact when 100 calls overlap', async () => {
    const a = rule('a', 100);
    const b = rule('b', 10);
    const limiter = new RateLimiter({ store, rules: [a, b] });

    const results = await Promise.all(
      Array.from({ length: 100 }, () => limiter.consume({})),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(await remaining(store, a)).toBe(90);
    expect(await remaining(store, b)).toBe(0);
  });

  it('charges only `c` in any(all(a, b), c) when `b` is spent', async () => {
    const [a, b, c] = [rule('a', 5), rule('b', 1), rule('c', 5)];
    await new RateLimiter({ store, rules: [b] }).consume({});
    const limiter = new RateLimiter({
      store,
      rules: [{ mode: 'any', rules: [{ mode: 'all', rules: [a, b] }, c] }],
    });

    expect((await limiter.consume({})).allowed).toBe(true);

    expect(await remaining(store, a)).toBe(5);
    expect(await remaining(store, b)).toBe(0);
    expect(await remaining(store, c)).toBe(4);
  });

  it('does not reject a cost-0 rule on a spent counter', async () => {
    const a = rule('a', 5);
    const spent = rule('spent', 1);
    await new RateLimiter({ store, rules: [spent] }).consume({});
    const limiter = new RateLimiter({
      store,
      rules: [{ ...spent, cost: 0 }, a],
    });

    const result = await limiter.consume({});

    expect(result.allowed).toBe(true);
    expect(result.rules[0]).toMatchObject({ name: 'spent', remaining: 0 });
    expect(await remaining(store, a)).toBe(4);
  });

  it('charges rules that share a bucket once, for their summed cost', async () => {
    const a = rule('a', 10, { bucket: 'shared', cost: 3 });
    const b = rule('b', 10, { bucket: 'shared', cost: 4 });
    const limiter = new RateLimiter({ store, rules: [a, b] });

    const first = await limiter.consume({});
    expect(first.rules.map((r) => r.remaining)).toEqual([3, 3]);
    expect(await remaining(store, a)).toBe(3);

    // 3 left. Charged separately, `a` would still fit.
    expect((await limiter.consume({})).allowed).toBe(false);
    expect(await remaining(store, a)).toBe(3);
  });
});

describe('InMemoryStore.consume', () => {
  // Each allows 5 and is back to full after 10 seconds.
  const algorithms = {
    fixedWindow: fixedWindow({ limit: 5, window: 10 }),
    slidingWindow: slidingWindow({ limit: 5, window: 10 }),
    slidingWindowCounter: slidingWindowCounter({ limit: 5, window: 10 }),
    tokenBucket: tokenBucket({ capacity: 5, refillRate: 0.5 }),
    leakyBucket: leakyBucket({ capacity: 5, leakRate: 0.5 }),
    shapingLeakyBucket: shapingLeakyBucket({ capacity: 5, leakRate: 0.5 }),
    gcra: gcra({ burst: 5, interval: 2 }),
  };
  const ops = Object.entries(algorithms).map(([key, algorithm]) => ({
    key,
    algorithm,
    cost: 1,
  }));
  const gate = { mode: 'all' as const, rules: ops.map((_, i) => i) };

  it('charges all seven algorithms once, or none of them', async () => {
    const store = new InMemoryStore();
    for (let i = 0; i < 3; i++) await store.consume({ ops, gate, now });

    // By now the sliding window's buffer holds only expired entries, so its
    // in-place `process` would evict them.
    const later = now + 30_000;
    const spent = {
      key: 'spent',
      algorithm: fixedWindow({ limit: 1, window: 1000 }),
      cost: 1,
    };
    await consumeOne(store, spent.key, spent.algorithm, later);
    const before = snapshot(store);

    const rejected = await store.consume({
      ops: [...ops, spent],
      gate: { mode: 'all', rules: [gate, 7] },
      now: later,
    });
    expect(rejected.map((r) => r.allowed)).toEqual([
      ...ops.map(() => true),
      false,
    ]);
    expect(snapshot(store)).toBe(before);

    const passed = await store.consume({ ops, gate, now: later });
    expect(passed.map((r) => r.remaining)).toEqual(ops.map(() => 4));
    // 4 more fit and 5 don't, so exactly one was charged.
    for (const { key, algorithm } of ops) {
      const fits = async (cost: number) =>
        (await store.peek<any, any>(key, algorithm, later, cost)).allowed;
      expect([key, await fits(4), await fits(5)]).toEqual([key, true, false]);
    }
  });

  it.each([0, 3, 7])(
    'writes nothing when the op at index %i throws',
    async (position) => {
      const store = new InMemoryStore();
      await store.consume({ ops, gate, now });
      const before = snapshot(store);
      const tooExpensive = {
        key: 'bad',
        algorithm: fixedWindow({ limit: 5, window: 10 }),
        cost: 6,
      };

      await expect(
        store.consume({
          ops: [
            ...ops.slice(0, position),
            tooExpensive,
            ...ops.slice(position),
          ],
          gate: { mode: 'all', rules: [...gate.rules, 7] },
          now: now + 30_000,
        }),
      ).rejects.toThrow(BadArgumentsException);

      expect(snapshot(store)).toBe(before);
    },
  );
});
