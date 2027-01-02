import {
  BadArgumentsException,
  LimitRule,
  RateLimiter,
  RuleOrGroup,
} from '@limitkit/core';
import { Pool } from 'pg';
import {
  fixedWindow,
  gcra,
  initSchema,
  leakyBucket,
  PostgresStore,
  pruneOlderThan,
  shapingLeakyBucket,
  slidingWindow,
  slidingWindowCounter,
  tokenBucket,
} from '../src';
import { consumeOne } from '../test-utils';

const now = 1_000_000;
/** Seconds. Long enough that no window ends while a test runs. */
const LONG = 1_000_000;

const STATE_TABLES = [
  'fixed_window_state',
  'sliding_window_counter_state',
  'token_bucket_state',
  'leaky_bucket_state',
  'shaping_leaky_bucket_state',
  'gcra_state',
  'custom_state',
  'sliding_window_log',
];

const rule = (
  name: string,
  limit: number,
  extra: Partial<LimitRule> = {},
): LimitRule => ({
  name,
  key: 'k',
  policy: fixedWindow({ window: LONG, limit }),
  ...extra,
});

describe('PostgresStore atomic consume', () => {
  let pool: Pool;
  let store: PostgresStore;

  const limiterOf = (...rules: RuleOrGroup[]) =>
    new RateLimiter({ store, rules });

  /** Charged amount per rule name or bucket, for fixed-window rules. */
  const charged = async () => {
    const { rows } = await pool.query(
      `SELECT split_part(key, ':', 2) AS name, count
       FROM limitkit.fixed_window_state
       JOIN limitkit.rate_limit_state ON id = state_id`,
    );
    return Object.fromEntries(rows.map((r) => [r.name, r.count]));
  };

  /** Every row of every child table and the log. */
  const snapshot = async () => {
    const tables: Record<string, any[]> = {};
    for (const table of STATE_TABLES)
      tables[table] = (
        await pool.query(`SELECT * FROM limitkit.${table} ORDER BY 1`)
      ).rows;
    return tables;
  };

  const anchorKeys = async () =>
    (
      await pool.query('SELECT key FROM limitkit.rate_limit_state ORDER BY key')
    ).rows.map((r) => r.key);

  beforeAll(async () => {
    pool = new Pool({
      host: process.env.POSTGRES_HOST ?? 'localhost',
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      user: 'limitkit',
      password: 'limitkit',
      database: 'limitkit',
      // A statement stuck on a lock fails its test instead of hanging the suite.
      statement_timeout: 4_000,
    });
    await initSchema(pool);
    store = new PostgresStore(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE limitkit.rate_limit_state CASCADE');
  });

  afterAll(async () => {
    await pool.end();
  });

  it('charges no rule when a later one rejects, however often it is retried', async () => {
    const limiter = limiterOf(rule('a', 100), rule('b', 1));
    const remainingOfA = async () =>
      (await limiter.peek({})).rules[0].remaining;

    expect((await limiter.consume({})).allowed).toBe(true);
    const before = await remainingOfA();

    for (let i = 0; i < 50; i++)
      expect(await limiter.consume({})).toMatchObject({
        allowed: false,
        failedRule: 'b',
      });

    expect(await remainingOfA()).toBe(before);
  });

  it('stays exact when many requests race for two limits', async () => {
    const limiter = limiterOf(rule('a', 100), rule('b', 10));

    const results = await Promise.all(
      Array.from({ length: 100 }, () => limiter.consume({})),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(await charged()).toEqual({ a: 10, b: 10 });
  });

  it('runs every algorithm in one request, and writes none of them on a rejection', async () => {
    const algorithms = [
      fixedWindow({ limit: 10, window: 10 }),
      slidingWindow({ limit: 10, window: 10 }),
      slidingWindowCounter({ limit: 10, window: 10 }),
      tokenBucket({ capacity: 10, refillRate: 1 }),
      leakyBucket({ capacity: 10, leakRate: 1 }),
      shapingLeakyBucket({ capacity: 10, leakRate: 1 }),
      gcra({ burst: 10, interval: 1 }),
    ];
    const ops = algorithms.map((algorithm, i) => ({
      key: `together-${i}`,
      algorithm,
      cost: 2,
    }));
    const all = (count: number) => ({
      mode: 'all' as const,
      rules: [...Array(count).keys()],
    });

    for (const at of [now, now + 1_000, now + 2_000]) {
      const together = await store.consume({ ops, gate: all(7), now: at });
      const alone = [];
      for (const [i, algorithm] of algorithms.entries())
        alone.push(await consumeOne(store, `alone-${i}`, algorithm, at, 2));

      expect(together.every((r) => r.allowed)).toBe(true);
      expect(together).toEqual(alone);
    }

    const spent = fixedWindow({ limit: 1, window: LONG });
    await consumeOne(store, 'spent', spent, now);
    const before = await snapshot();

    // Late enough that the log holds expired entries, which must survive too.
    const results = await store.consume({
      ops: [...ops, { key: 'spent', algorithm: spent, cost: 1 }],
      gate: all(8),
      now: now + 60_000,
    });

    expect(results.map((r) => r.allowed)).toEqual([
      ...Array(7).fill(true),
      false,
    ]);
    expect(before.sliding_window_log).toHaveLength(6);
    expect(await snapshot()).toEqual(before);
  });

  it('charges nothing inside a nested group that rejected', async () => {
    const b = rule('b', 1);
    await limiterOf(b).consume({});

    const result = await limiterOf({
      mode: 'any',
      rules: [{ mode: 'all', rules: [rule('a', 5), b] }, rule('c', 5)],
    }).consume({});

    expect(result.allowed).toBe(true);
    expect(await charged()).toEqual({ b: 1, c: 1 });
  });

  it('a zero-cost rule on a spent counter neither rejects nor charges', async () => {
    const full = rule('full', 1);
    await limiterOf(full).consume({});

    const result = await limiterOf({ ...full, cost: 0 }, rule('a', 5)).consume(
      {},
    );

    expect(result.allowed).toBe(true);
    expect(await charged()).toEqual({ full: 1, a: 1 });
  });

  it.each([
    ['FixedWindow', fixedWindow({ window: LONG, limit: 10 })],
    ['SlidingWindow', slidingWindow({ window: LONG, limit: 10 })],
  ])(
    'charges rules sharing a bucket once for the summed cost (%s)',
    async (_name, policy) => {
      const shared = (name: string, cost: number) =>
        rule(name, 10, { policy, cost, bucket: 'shared' });

      const result = await limiterOf(shared('a', 3), shared('b', 4)).consume(
        {},
      );

      expect(result.allowed).toBe(true);
      expect(result.rules.map((r) => r.remaining)).toEqual([3, 3]);
      // 10 - 7 charged - the peeked request's own 1.
      const after = await limiterOf(shared('probe', 1)).peek({});
      expect(after.rules[0].remaining).toBe(2);
    },
  );

  it('leaves no rows and no checked-out client when a cost can never fit', async () => {
    const algorithm = fixedWindow({ limit: 10, window: 60 });

    await expect(
      store.consume({
        ops: [
          { key: 'fits', algorithm, cost: 1 },
          { key: 'too-big', algorithm, cost: 11 },
        ],
        gate: { mode: 'all', rules: [0, 1] },
        now,
      }),
    ).rejects.toThrow(BadArgumentsException);

    expect(await anchorKeys()).toEqual([]);
    expect(Object.values(await snapshot()).flat()).toEqual([]);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it('never deadlocks when limiters list the same keys in opposite order, even while pruning', async () => {
    const a = rule('a', 50);
    const b = rule('b', 50, {
      policy: slidingWindow({ window: LONG, limit: 50 }),
    });
    const forward = limiterOf(a, b);
    const backward = limiterOf(b, a);

    const settled = await Promise.allSettled(
      Array.from({ length: 500 }, (_, i): Promise<unknown> => {
        if (i % 5 === 4) return pruneOlderThan(pool, 0);
        return (i % 2 ? forward : backward).consume({});
      }),
    );

    expect(
      settled.flatMap((s) => (s.status === 'rejected' ? [s.reason] : [])),
    ).toEqual([]);
  }, 20_000);

  it('pruneOlderThan skips a locked row, and deletes it once the lock is gone', async () => {
    const algorithm = fixedWindow({ limit: 10, window: 60 });
    await consumeOne(store, 'free', algorithm, now);
    await consumeOne(store, 'locked', algorithm, now);
    await pool.query(
      "UPDATE limitkit.rate_limit_state SET updated_at = now() - interval '2 days'",
    );
    const DAY_MS = 24 * 60 * 60 * 1000;

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      // The same lock strength as the upsert in `consume`.
      await holder.query(
        "SELECT id FROM limitkit.rate_limit_state WHERE key = 'locked' FOR NO KEY UPDATE",
      );

      const start = Date.now();
      expect(await pruneOlderThan(pool, DAY_MS)).toBe(1);
      expect(Date.now() - start).toBeLessThan(1_000);
      expect(await anchorKeys()).toEqual(['locked']);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    expect(await pruneOlderThan(pool, DAY_MS)).toBe(1);
    expect(await anchorKeys()).toEqual([]);
  });
});
