import { createClient, RedisClientType } from 'redis';
import {
  fixedWindow,
  gcra,
  leakyBucket,
  RedisStore,
  shapingLeakyBucket,
  slidingWindow,
  slidingWindowCounter,
  tokenBucket,
} from '../src';
import { consumeOne } from '../test-utils';

/** A realistic epoch: it leaves the least room for fractions in a double. */
const now = 1_700_000_000_000;
const THIRD = 1 / 3;

/** Configs whose time per request, or window, isn't a whole millisecond. */
const configs: [string, any, number][] = [
  [
    'shapingLeakyBucket, 333.3 ms each',
    shapingLeakyBucket({ capacity: 3, leakRate: 3 }),
    3,
  ],
  [
    'shapingLeakyBucket, 0.3 ms each',
    shapingLeakyBucket({ capacity: 5, leakRate: 3000 }),
    5,
  ],
  ['gcra, 333.3 ms each', gcra({ burst: 3, interval: THIRD }), 3],
  ['gcra, 0.5 ms each', gcra({ burst: 5, interval: 0.0005 }), 5],
  ['leakyBucket', leakyBucket({ capacity: 3, leakRate: 3 }), 3],
  ['tokenBucket', tokenBucket({ capacity: 3, refillRate: 3 }), 3],
  ['fixedWindow', fixedWindow({ limit: 3, window: THIRD }), 3],
  ['slidingWindow', slidingWindow({ limit: 3, window: THIRD }), 3],
  [
    'slidingWindowCounter',
    slidingWindowCounter({ limit: 3, window: THIRD }),
    3,
  ],
];

describe('RedisStore with fractional milliseconds', () => {
  let redis: RedisClientType;
  let store: RedisStore;

  beforeAll(async () => {
    redis = createClient();
    await redis.connect();
    store = new RedisStore(redis);
  });
  beforeEach(async () => {
    await redis.flushDb();
  });
  afterAll(async () => {
    await redis.flushDb();
    await redis.quit();
  });

  /** How many of `n` simultaneous requests are allowed. */
  const burst = async (algorithm: any, at: number, n: number) => {
    let allowed = 0;
    for (let i = 0; i < n; i++)
      if ((await consumeOne(store, 'k', algorithm, at)).allowed) allowed++;
    return allowed;
  };

  it.each(configs)(
    'admits exactly the limit, again once idle (%s)',
    async (_name, algorithm, limit) => {
      expect(await burst(algorithm, now, limit + 2)).toBe(limit);
      expect(await burst(algorithm, now + 10_000, limit + 2)).toBe(limit);
    },
  );

  it.each(configs.filter(([name]) => name.includes('333.3')))(
    'admits one more as each request drains (%s)',
    async (_name, algorithm, limit) => {
      await burst(algorithm, now, limit);
      // Drains at 333.3, 666.7 and 1000 ms.
      for (const [at, expected] of [
        [333, 0],
        [334, 1],
        [666, 0],
        [667, 1],
        [999, 0],
        [1000, 1],
      ])
        expect([at, await burst(algorithm, now + at, 2)]).toEqual([
          at,
          expected,
        ]);
    },
  );

  it.each([
    shapingLeakyBucket({ capacity: 3, leakRate: 3 }),
    gcra({ burst: 3, interval: THIRD }),
  ])('availableAt is never too early (%#)', async (algorithm) => {
    await burst(algorithm, now, 3);
    const { allowed, availableAt } = await consumeOne(
      store,
      'k',
      algorithm,
      now,
    );
    expect(allowed).toBe(false);
    // Drains at 333.3 ms (gcra) or 1000 ms (the shaper's next free slot).
    expect(
      (await consumeOne(store, 'k', algorithm, availableAt as number)).allowed,
    ).toBe(true);
  });
});
