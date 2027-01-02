import {
  Algorithm,
  BadArgumentsException,
  Gate,
  LimitRule,
  opsToCharge,
  RateLimiter,
} from '@limitkit/core';
import Redis from 'ioredis';
import { createClient, RedisClientType } from 'redis';
import {
  fixedWindow,
  gcra,
  leakyBucket,
  RedisCompatible,
  RedisStore,
  shapingLeakyBucket,
  slidingWindow,
  slidingWindowCounter,
  tokenBucket,
} from '../src';
import { consumeOne } from '../test-utils';

const now = 1_000_000;

const all = (...rules: Gate[]): Gate => ({ mode: 'all', rules });
const any = (...rules: Gate[]): Gate => ({ mode: 'any', rules });

const fixed = (limit: number) => fixedWindow({ window: 3600, limit });

/** Policies that can't refill or roll over while a test runs in real time. */
const sliding = (limit: number) => slidingWindow({ window: 3600, limit });
const bucket = (capacity: number) =>
  tokenBucket({ capacity, refillRate: 0.0001 });

const sevenAlgorithms: (Algorithm<any> & RedisCompatible)[] = [
  fixed(5),
  sliding(5),
  slidingWindowCounter({ window: 3600, limit: 5 }),
  tokenBucket({ capacity: 5, refillRate: 0.01 }),
  leakyBucket({ capacity: 5, leakRate: 0.01 }),
  shapingLeakyBucket({ capacity: 5, leakRate: 0.01 }),
  gcra({ burst: 5, interval: 100 }),
];

/** Every key with a hash of its value and its absolute expiry. */
const DUMP_ALL = `
  local keys = redis.call('KEYS', '*')
  table.sort(keys)
  local out = {}
  for i, key in ipairs(keys) do
    out[i] = key .. ' ' .. redis.sha1hex(redis.call('DUMP', key)) .. ' ' .. redis.call('PEXPIRETIME', key)
  end
  return out`;

type Command = (...args: string[]) => Promise<unknown>;

const clients: [
  string,
  () => Promise<{ store: RedisStore; command: Command; close: () => unknown }>,
][] = [
  [
    'node-redis',
    async () => {
      const redis: RedisClientType = createClient();
      await redis.connect();
      return {
        store: new RedisStore(redis),
        command: (...args) => redis.sendCommand(args),
        close: () => redis.quit(),
      };
    },
  ],
  [
    'ioredis',
    async () => {
      const redis = new Redis('redis://localhost:6379', {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
      });
      await redis.connect();
      return {
        store: new RedisStore(redis),
        command: (command, ...args) => redis.call(command, ...args),
        close: () => redis.disconnect(),
      };
    },
  ],
];

describe.each(clients)('RedisStore atomic consume (%s)', (_name, connect) => {
  let store: RedisStore;
  let command: Command;
  let close: () => unknown;

  const keys = () => command('KEYS', '*');
  const dumpAll = () => command('EVAL', DUMP_ALL, '0');
  /** Quota left. A zero-cost peek doesn't count itself. */
  const left = async (key: string, limit: number) =>
    (await store.peek(key, fixed(limit), now, 0)).remaining;

  beforeAll(async () => {
    ({ store, command, close } = await connect());
  });

  beforeEach(async () => {
    await command('FLUSHDB');
  });

  afterAll(async () => {
    await command('FLUSHDB');
    await close();
  });

  describe('through RateLimiter', () => {
    it('does not charge rule 1 when rule 2 rejects', async () => {
      const limiter = new RateLimiter({
        store,
        rules: [
          { name: 'first', key: 'k', policy: sliding(100) },
          { name: 'second', key: 'k', policy: bucket(3) },
        ],
      });
      for (let i = 0; i < 3; i++)
        expect((await limiter.consume({})).allowed).toBe(true);
      const before = (await limiter.peek({})).rules[0].remaining;
      expect(before).toBe(96);

      for (let i = 0; i < 50; i++)
        expect((await limiter.consume({})).failedRule).toBe('second');

      expect((await limiter.peek({})).rules[0].remaining).toBe(before);
    });

    it('charges exactly the allowed requests under concurrency', async () => {
      const limiter = new RateLimiter({
        store,
        rules: [
          { name: 'first', key: 'k', policy: sliding(100) },
          { name: 'second', key: 'k', policy: bucket(10) },
        ],
      });

      const results = await Promise.all(
        Array.from({ length: 100 }, () => limiter.consume({})),
      );

      expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
      // 100 - 10 charged - 1 for the peek itself
      expect((await limiter.peek({})).rules[0].remaining).toBe(89);
    });

    it('does not let a zero-cost rule reject on a spent counter', async () => {
      const limiter = new RateLimiter<{ cost: number }>({
        store,
        rules: [
          {
            name: 'probe',
            key: 'k',
            cost: (ctx) => ctx.cost,
            policy: sliding(1),
          },
          { name: 'other', key: 'k', policy: sliding(10) },
        ],
      });
      expect((await limiter.consume({ cost: 1 })).allowed).toBe(true);
      expect((await limiter.consume({ cost: 1 })).failedRule).toBe('probe');

      const result = await limiter.consume({ cost: 0 });

      expect(result.allowed).toBe(true);
      expect(result.rules.map(({ remaining }) => remaining)).toEqual([0, 8]);
    });

    it('charges rules that share a bucket once, for their summed cost', async () => {
      const shared = (name: string, cost: number): LimitRule => ({
        name,
        bucket: 'shared',
        key: 'k',
        cost,
        policy: sliding(20),
      });
      const limiter = new RateLimiter({
        store,
        rules: [
          shared('a', 2),
          shared('b', 3),
          { name: 'c', key: 'k', policy: sliding(20) },
        ],
      });

      const remaining = async () =>
        (await limiter.consume({})).rules.map((rule) => rule.remaining);

      expect(await remaining()).toEqual([15, 15, 19]);
      expect(await remaining()).toEqual([10, 10, 18]);
    });
  });

  it('matches single-op calls for all seven algorithms', async () => {
    const ops = (cost: number) =>
      sevenAlgorithms.map((algorithm, i) => ({
        key: `batch:${i}`,
        algorithm,
        cost,
      }));
    const indexes = sevenAlgorithms.map((_, i) => i);

    let time = now;
    for (const [step, cost] of [
      [0, 1],
      [150, 2],
      [0, 3],
      [60_000, 1],
      [400_000, 2],
      [4_000_000, 1],
    ]) {
      time += step;
      const expected = [];
      for (const [i, algorithm] of sevenAlgorithms.entries())
        expected.push(
          await consumeOne(store, `single:${i}`, algorithm, time, cost),
        );

      // `any` charges each passing op whatever the others do.
      expect(
        await store.consume({
          ops: ops(cost),
          gate: any(...indexes),
          now: time,
        }),
      ).toEqual(expected);
    }

    await consumeOne(store, 'spent', fixed(1), time);
    const before = await dumpAll();
    // 7 batch keys, 7 single keys, 2 sliding window counters, and `spent`
    expect(before).toHaveLength(17);

    const results = await store.consume({
      ops: [...ops(1), { key: 'spent', algorithm: fixed(1), cost: 1 }],
      gate: all(...indexes, 7),
      now: time + 1,
    });

    expect(results[7].allowed).toBe(false);
    expect(results.slice(0, 7).some(({ allowed }) => allowed)).toBe(true);
    expect(await dumpAll()).toEqual(before);
  });

  it('charges only c in any(all(a, b), c) when b is spent', async () => {
    await consumeOne(store, 'b', fixed(1), now);

    const results = await store.consume({
      ops: [
        { key: 'a', algorithm: fixed(5), cost: 1 },
        { key: 'b', algorithm: fixed(1), cost: 1 },
        { key: 'c', algorithm: fixed(5), cost: 1 },
      ],
      gate: any(all(0, 1), 2),
      now,
    });

    expect(results.map(({ allowed }) => allowed)).toEqual([true, false, true]);
    expect(await left('a', 5)).toBe(5);
    expect(await left('c', 5)).toBe(4);
  });

  it('only reports a single op that the gate does not mention', async () => {
    const [result] = await store.consume({
      ops: [{ key: 'k', algorithm: fixed(5), cost: 1 }],
      gate: all(),
      now,
    });

    expect(result).toMatchObject({ allowed: true, remaining: 4 });
    expect(await keys()).toEqual([]);
  });

  it('throws and writes nothing when a cost exceeds its limit', async () => {
    await expect(
      store.consume({
        ops: [
          { key: 'a', algorithm: fixed(5), cost: 1 },
          { key: 'b', algorithm: bucket(5), cost: 6 },
        ],
        gate: any(0, 1),
        now,
      }),
    ).rejects.toThrow(BadArgumentsException);
    expect(await keys()).toEqual([]);
  });

  it('recovers after SCRIPT FLUSH', async () => {
    const consume = () =>
      store.consume({
        ops: [
          { key: 'a', algorithm: fixed(5), cost: 1 },
          { key: 'b', algorithm: bucket(5), cost: 1 },
        ],
        gate: all(0, 1),
        now,
      });
    await consume();
    await command('SCRIPT', 'FLUSH');

    expect((await consume()).map(({ remaining }) => remaining)).toEqual([3, 3]);
  });

  it('agrees with opsToCharge on generated gates', async () => {
    // Seeded, so a failure reproduces.
    let seed = 42;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const randomGate = (depth: number): Gate =>
      depth === 0 || random(4) === 0
        ? random(5)
        : {
            mode: random(2) ? 'all' : 'any',
            rules: Array.from({ length: random(4) }, () =>
              randomGate(depth - 1),
            ),
          };
    const gates = [all(), any(), 0, 1, all(0, 0), any(all(0, 2), 0)];
    while (gates.length < 60) gates.push(randomGate(3));

    // Ops 1 and 3 are spent.
    for (const key of ['1', '3'])
      await consumeOne(store, key, fixed(5), now, 5);

    let rejected = 0;
    for (const [g, gate] of gates.entries()) {
      const ops = [0, 1, 2, 3, 4].map((i) => ({
        key: i % 2 ? `${i}` : `${g}:${i}`,
        algorithm: fixed(5),
        cost: 1,
      }));
      const results = await store.consume({ ops, gate, now });
      const charged = opsToCharge(gate, results);
      if (charged.length === 0) rejected++;

      const actual = await Promise.all(ops.map(({ key }) => left(key, 5)));
      expect({ gate, left: actual }).toEqual({
        gate,
        left: ops.map((_, i) => (i % 2 ? 0 : charged.includes(i) ? 4 : 5)),
      });
    }
    expect(rejected).toBeGreaterThan(5);
    expect(rejected).toBeLessThan(55);
  });

  describe('custom algorithms', () => {
    const custom = (luaScript: string) =>
      Object.assign(fixed(5), { luaScript });
    const consumeWith = (algorithm: Algorithm<any> & RedisCompatible) =>
      store.consume({
        ops: [
          { key: 'a', algorithm: bucket(5), cost: 1 },
          { key: 'b', algorithm, cost: 1 },
        ],
        gate: any(0, 1),
        now,
      });

    it('may end their script on a comment', async () => {
      const script = `${fixed(5).luaScript.trimEnd()} -- comment`;

      const results = await consumeWith(custom(script));

      expect(results.map(({ remaining }) => remaining)).toEqual([4, 4]);
      expect(await left('b', 5)).toBe(4);
    });

    it('write nothing when one returns an error reply', async () => {
      const script = 'return redis.error_reply("ERR custom failure")';

      await expect(consumeWith(custom(script))).rejects.toThrow(
        'custom failure',
      );
      expect(await keys()).toEqual([]);
    });
  });
});
